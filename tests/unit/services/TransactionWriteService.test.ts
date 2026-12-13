import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Principal } from '../../../src/auth/principals.js';
import {
  isOrdinaryTransaction,
  type ExistingTransaction,
} from '../../../src/domain/transactionMutations.js';
import type { Job } from '../../../src/domain/entities/Job.js';
import { TransactionWriteService } from '../../../src/services/TransactionWriteService.js';

const account = randomUUID();
const transactionId = randomUUID();
const allowed: Principal = {
  id: 'test-client',
  role: 'reader',
  transactionCreateAccounts: [account],
  transactionUpdateAccounts: [account],
  transactionUndoAccounts: [account],
};
const target = { accountId: account, transactionId, date: '2026-12-12' };
const reviewed = { ...target, requestId: randomUUID(), revision: 'a'.repeat(64) };

function fixture() {
  const budget = {
    createMachineTransaction: vi.fn(async () => ({ transactionId, replayed: false })),
    previewMachineTransaction: vi.fn(async () => ({
      ...target,
      revision: reviewed.revision,
      amountMinor: -1234,
      payeeId: null,
      categoryId: null,
      notes: null,
      cleared: false,
    })),
    mutateMachineTransaction: vi.fn(async () => ({ transactionId, replayed: false })),
  };
  const data = new Map<string, { payload_hash: string; transaction_id: string | null }>();
  const requests = {
    claim: vi.fn((key: string, hash: string) => {
      const existed = data.get(key);
      if (!existed) data.set(key, { payload_hash: hash, transaction_id: null });
      return {
        created: !existed,
        matches: !existed || existed.payload_hash === hash,
        transactionId: existed?.transaction_id ?? null,
      };
    }),
    find: vi.fn((key: string) => data.get(key) ?? null),
    complete: vi.fn((key: string, id: string) => {
      data.get(key)!.transaction_id = id;
    }),
  };
  const audit = { log: vi.fn() };
  const jobs = {
    createJob: vi.fn(() => ({ id: 'job' }) as Job),
    markJobRunning: vi.fn(),
    markJobSucceeded: vi.fn(),
    markJobFailed: vi.fn(),
  };
  return {
    budget,
    requests,
    audit,
    jobs,
    service: new TransactionWriteService(budget, requests, audit, jobs, 'budget'),
  };
}

describe('transaction mutation service', () => {
  it('does not treat reader/operator, another account, or update as deletion permission', async () => {
    const f = fixture();
    await expect(f.service.mutate(allowed, 'delete', reviewed)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      f.service.mutate({ id: 'op', role: 'operator' }, 'delete', reviewed)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      f.service.preview(allowed, { ...target, accountId: randomUUID() })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.requests.claim).not.toHaveBeenCalled();
    expect(f.budget.mutateMachineTransaction).not.toHaveBeenCalled();
  });

  it('rejects an edit that attempts to change account, reconciliation, or provenance', async () => {
    const f = fixture();
    for (const patch of [
      { reconciled: true },
      { accountId: randomUUID() },
      { imported_id: 'x' },
      {},
    ]) {
      await expect(f.service.mutate(allowed, 'update', { ...reviewed, patch })).rejects.toThrow();
    }
    expect(f.budget.mutateMachineTransaction).not.toHaveBeenCalled();
  });

  it('only performs identical concurrent requests once and scopes journal ownership to each client', async () => {
    const f = fixture();
    const edit = { ...reviewed, patch: { notes: 'private fixture memo' } };
    const results = await Promise.allSettled([
      f.service.mutate(allowed, 'update', edit),
      f.service.mutate(allowed, 'update', edit),
    ]);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    await expect(f.service.mutate(allowed, 'update', edit)).resolves.toMatchObject({
      replayed: true,
    });
    await expect(
      f.service.mutate(allowed, 'update', { ...edit, patch: { notes: 'changed' } })
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    expect(f.budget.mutateMachineTransaction).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.audit.log.mock.calls)).not.toContain('private fixture memo');
    expect(JSON.stringify(f.jobs.createJob.mock.calls)).not.toContain('private fixture memo');
  });

  it('does not let a different client undo the original create', async () => {
    const f = fixture();
    const original = {
      requestId: randomUUID(),
      accountId: account,
      date: target.date,
      amountMinor: -1234,
      categoryId: randomUUID(),
      payeeId: randomUUID(),
    };
    await f.service.create(allowed, original);
    const undo = { ...reviewed, originalRequestId: original.requestId };
    await expect(
      f.service.mutate({ ...allowed, id: 'different' }, 'undo', undo)
    ).rejects.toMatchObject({ code: 'INVALID_TARGET' });
    await expect(f.service.mutate(allowed, 'undo', undo)).resolves.toMatchObject({ transactionId });
    expect(f.budget.mutateMachineTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        original: {
          operationId: expect.stringMatching(/^[a-f0-9]{64}$/),
          payloadHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      })
    );
  });

  it('fails closed on an ambiguous SDK write and never reapplies the saved request', async () => {
    const f = fixture();
    f.budget.mutateMachineTransaction.mockRejectedValueOnce(new Error('raw private SDK error'));
    const args = { ...reviewed, patch: { amountMinor: -1235 } };
    await expect(f.service.mutate(allowed, 'update', args)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
    await expect(f.service.mutate(allowed, 'update', args)).rejects.toMatchObject({
      code: 'CHECK_REQUIRED',
    });
    expect(f.budget.mutateMachineTransaction).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.audit.log.mock.calls)).not.toContain('raw private SDK error');
  });

  it('excludes transfers, schedules, splits, reconciled and imported or linked rows', () => {
    const row: ExistingTransaction = {
      id: transactionId,
      account,
      date: target.date,
      amount: -1234,
      reconciled: false,
    };
    expect(isOrdinaryTransaction(row)).toBe(true);
    for (const patch of [
      { transfer_id: randomUUID() },
      { schedule: randomUUID() },
      { is_parent: true },
      { parent_id: randomUUID() },
      { is_child: true },
      { subtransactions: [{}] },
      { reconciled: true },
      { reconciled: undefined },
      { starting_balance_flag: true },
      { imported_id: 'bank-id' },
      { imported_payee: 'merchant' },
      { raw_synced_data: 'linked' },
    ]) {
      expect(isOrdinaryTransaction({ ...row, ...patch })).toBe(false);
    }
  });
});
