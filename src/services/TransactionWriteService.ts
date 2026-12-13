import { z } from 'zod';
import { transactionGrants, type Principal } from '../auth/principals.js';
import { createPayloadHash, transactionDigest as digest } from '../domain/transactionMutations.js';
import type { ActualBudgetAdapter } from '../infra/ActualBudgetAdapter.js';
import type { AuditRepository } from '../infra/repositories/AuditRepository.js';
import type { TransactionRequestRepository } from '../infra/repositories/TransactionRequestRepository.js';
import { IntegrationError, integrationError } from './IntegrationService.js';
import type { JobService } from './JobService.js';

export const createTransactionInput = z.strictObject({
  requestId: z
    .uuid()
    .describe('Reuse this UUID only when retrying the exact same approved transaction'),
  accountId: z.uuid(),
  date: z.iso.date(),
  amountMinor: z
    .number()
    .int()
    .min(-100_000_000)
    .max(100_000_000)
    .refine((x) => x !== 0),
  payeeId: z.uuid(),
  categoryId: z.uuid(),
  notes: z.string().trim().max(500).optional(),
});
export type CreateTransactionInput = z.infer<typeof createTransactionInput>;

export const transactionTargetInput = z.strictObject({
  accountId: z.uuid(),
  transactionId: z.uuid(),
  date: z.iso.date(),
});
const reviewedInput = transactionTargetInput.extend({
  requestId: createTransactionInput.shape.requestId,
  revision: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .describe('Copy the revision from preview_transaction'),
});
const patchInput = createTransactionInput
  .pick({ date: true, amountMinor: true, payeeId: true, categoryId: true, notes: true })
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, 'Provide at least one field to change');
export const updateTransactionInput = reviewedInput.extend({ patch: patchInput });
export const deleteTransactionInput = reviewedInput;
export const undoTransactionInput = reviewedInput.extend({ originalRequestId: z.uuid() });
type MutationAction = 'update' | 'delete' | 'undo';
const mutationErrors = {
  INVALID_TARGET: [
    400,
    'Choose an eligible single transaction in an allowed, open on-budget account',
  ],
  STALE_TRANSACTION: [409, 'The transaction no longer matches the reviewed or original details'],
  POSSIBLE_DUPLICATE: [409, 'A similar transaction exists; review the existing entry'],
  CHECK_REQUIRED: [
    409,
    'This attempt could not be confirmed. Inspect Actual before using a new request ID',
  ],
  SYNC_PENDING: [
    503,
    'The local change may have succeeded. Verify sync in Actual before trying again',
  ],
} as const;

export class TransactionWriteService {
  constructor(
    private budget: Pick<
      ActualBudgetAdapter,
      'createMachineTransaction' | 'previewMachineTransaction' | 'mutateMachineTransaction'
    >,
    private requests: Pick<TransactionRequestRepository, 'claim' | 'complete' | 'find'>,
    private audit: Pick<AuditRepository, 'log'>,
    private jobs: Pick<
      JobService,
      'createJob' | 'markJobRunning' | 'markJobSucceeded' | 'markJobFailed'
    >,
    private budgetId: string
  ) {}

  async create(principal: Principal, value: unknown) {
    const input = createTransactionInput.parse(value);
    if (!principal.transactionCreateAccounts?.includes(input.accountId))
      throw new IntegrationError('FORBIDDEN', 403, 'This client may not write to that account');

    const operationId = digest([this.budgetId, principal.id, input.requestId]);
    const payloadHash = createPayloadHash(
      input.accountId,
      input.date,
      input.amountMinor,
      input.payeeId,
      input.categoryId,
      input.notes
    );
    const job = this.jobs.createJob({
      budgetId: this.budgetId,
      type: 'integration_transaction_create',
      metadata: { principalId: principal.id, transport: 'mcp' },
    });
    this.jobs.markJobRunning(job.id);
    try {
      const previous = this.requests.claim(operationId, payloadHash);
      if (!previous.matches)
        throw new IntegrationError(
          'REQUEST_CONFLICT',
          409,
          'Request ID was already used for different details'
        );
      const result = await this.budget.createMachineTransaction(
        input,
        operationId,
        previous.created
      );
      if (
        !('error' in result) &&
        previous.transactionId &&
        result.transactionId !== previous.transactionId
      )
        throw new IntegrationError(
          'CHECK_REQUIRED',
          409,
          'The prior transaction can no longer be verified'
        );
      if ('error' in result) {
        const errors = {
          INVALID_TARGET: [
            400,
            'Choose an open on-budget account, visible category, and existing non-transfer payee',
          ],
          POSSIBLE_DUPLICATE: [
            409,
            'A similar transaction exists; review the existing entry before proceeding',
          ],
          CHECK_REQUIRED: [
            409,
            'The attempt was not confirmed; inspect Actual before re-entering this transaction',
          ],
          SYNC_PENDING: [
            503,
            'The transaction was added locally; retry only with the same request ID to check sync',
          ],
        } as const;
        const [status, message] = errors[result.error];
        throw new IntegrationError(result.error, status, message);
      }
      if (!previous.transactionId) this.requests.complete(operationId, result.transactionId);
      this.jobs.markJobSucceeded(job.id);
      this.audit.log({
        eventType: 'integration_transaction_create',
        entityType: 'Integration',
        entityId: job.id,
        metadata: { principalId: principal.id, replayed: result.replayed },
      });
      return { ...result, status: 'synced' as const, jobId: job.id };
    } catch (error) {
      const safe = integrationError(error);
      this.jobs.markJobFailed(job.id, safe.message);
      this.audit.log({
        eventType: 'integration_transaction_create_failed',
        entityType: 'Integration',
        entityId: job.id,
        metadata: { principalId: principal.id, code: safe.code },
      });
      throw safe;
    }
  }

  async preview(principal: Principal, value: unknown) {
    const input = transactionTargetInput.parse(value);
    if (
      !(['update', 'delete', 'undo'] as const).some((action) =>
        principal[transactionGrants[`transaction:${action}`]]?.includes(input.accountId)
      )
    )
      throw new IntegrationError('FORBIDDEN', 403, 'This client may not write to that account');
    const job = this.jobs.createJob({
      budgetId: this.budgetId,
      type: 'integration_read',
      metadata: { principalId: principal.id, action: 'transaction_preview', transport: 'mcp' },
    });
    this.jobs.markJobRunning(job.id);
    try {
      const result = await this.budget.previewMachineTransaction(input);
      if ('error' in result && result.error)
        throw new IntegrationError(result.error, ...mutationErrors[result.error]);
      this.jobs.markJobSucceeded(job.id);
      this.audit.log({
        eventType: 'integration_read',
        entityType: 'Integration',
        entityId: job.id,
        metadata: { principalId: principal.id, action: 'transaction_preview' },
      });
      return result;
    } catch (error) {
      const safe = integrationError(error);
      this.jobs.markJobFailed(job.id, safe.message);
      this.audit.log({
        eventType: 'integration_read_failed',
        entityType: 'Integration',
        entityId: job.id,
        metadata: { principalId: principal.id, action: 'transaction_preview', code: safe.code },
      });
      throw safe;
    }
  }

  async mutate(principal: Principal, action: MutationAction, value: unknown) {
    const input = {
      update: updateTransactionInput,
      delete: deleteTransactionInput,
      undo: undoTransactionInput,
    }[action].parse(value);
    if (!principal[transactionGrants[`transaction:${action}`]]?.includes(input.accountId))
      throw new IntegrationError('FORBIDDEN', 403, 'This client may not write to that account');

    const originalRequestId =
      action === 'undo' ? undoTransactionInput.parse(value).originalRequestId : undefined;
    const patch = action === 'update' ? updateTransactionInput.parse(value).patch : undefined;
    const operationId = digest([this.budgetId, principal.id, input.requestId]);
    const payloadHash = digest([
      action,
      input.accountId,
      input.transactionId,
      input.date,
      input.revision,
      patch?.date,
      patch?.amountMinor,
      patch?.payeeId,
      patch?.categoryId,
      patch?.notes,
      originalRequestId,
    ]);
    const job = this.jobs.createJob({
      budgetId: this.budgetId,
      type: 'integration_transaction_mutation',
      metadata: { principalId: principal.id, action, transport: 'mcp' },
    });
    this.jobs.markJobRunning(job.id);
    try {
      let original: { operationId: string; payloadHash: string } | undefined;
      if (originalRequestId) {
        const originId = digest([this.budgetId, principal.id, originalRequestId]);
        const record = this.requests.find(originId);
        if (!record || record.transaction_id !== input.transactionId)
          throw new IntegrationError(
            'INVALID_TARGET',
            400,
            'Undo requires this client’s original create request'
          );
        original = { operationId: originId, payloadHash: record.payload_hash };
      }
      const previous = this.requests.claim(operationId, payloadHash);
      if (!previous.matches)
        throw new IntegrationError(
          'REQUEST_CONFLICT',
          409,
          'Request ID was already used for different details'
        );
      if (!previous.created && !previous.transactionId)
        throw new IntegrationError('CHECK_REQUIRED', ...mutationErrors.CHECK_REQUIRED);
      const result = previous.transactionId
        ? { transactionId: previous.transactionId, replayed: true }
        : await this.budget.mutateMachineTransaction({ ...input, patch, original });
      if ('error' in result) {
        const [status, message] = mutationErrors[result.error];
        throw new IntegrationError(result.error, status, message);
      }
      if (!previous.transactionId) this.requests.complete(operationId, result.transactionId);
      this.jobs.markJobSucceeded(job.id);
      this.audit.log({
        eventType: 'integration_transaction_mutation',
        entityType: 'Integration',
        entityId: job.id,
        metadata: { principalId: principal.id, action, replayed: result.replayed },
      });
      return { ...result, status: 'synced' as const, jobId: job.id };
    } catch (error) {
      const safe = integrationError(error);
      this.jobs.markJobFailed(job.id, safe.message);
      this.audit.log({
        eventType: 'integration_transaction_mutation_failed',
        entityType: 'Integration',
        entityId: job.id,
        metadata: { principalId: principal.id, action, code: safe.code },
      });
      throw safe;
    }
  }
}
