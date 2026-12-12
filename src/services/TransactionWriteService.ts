import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Principal } from '../auth/principals.js';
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

const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

export class TransactionWriteService {
  constructor(
    private budget: Pick<ActualBudgetAdapter, 'createMachineTransaction'>,
    private requests: Pick<TransactionRequestRepository, 'claim' | 'complete'>,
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
    const payloadHash = digest([
      input.accountId,
      input.date,
      input.amountMinor,
      input.payeeId,
      input.categoryId,
      input.notes ?? '',
    ]);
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
      const result = previous.transactionId
        ? { transactionId: previous.transactionId, replayed: true }
        : await this.budget.createMachineTransaction(input, operationId, previous.created);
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
}
