import { afterEach, describe, expect, it, vi } from 'vitest';
import { JobOrchestrator } from '../../../src/services/JobOrchestrator.js';
import type { Job } from '../../../src/domain/entities/Job.js';

vi.mock('../../../src/infra/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

afterEach(() => vi.useRealTimers());

function setup(syncBudget: (budgetId: string) => Promise<void>) {
  const jobsById = new Map<string, Job>();
  const jobs = {
    createJob: vi.fn((fields: { budgetId: string; type: string }) => {
      const job = { ...fields, id: `job-${jobsById.size + 1}` } as Job;
      jobsById.set(job.id, job);
      return job;
    }),
    getJob: (id: string) => jobsById.get(id),
    markJobRunning: vi.fn(),
    markJobSucceeded: vi.fn(),
    markJobFailedIfActive: vi.fn(),
  };
  const orchestrator = new JobOrchestrator(
    jobs as unknown as ConstructorParameters<typeof JobOrchestrator>[0],
    { syncBudget } as unknown as ConstructorParameters<typeof JobOrchestrator>[1],
    null!,
    null!,
    null!
  );
  return { jobs, orchestrator };
}

describe('standalone sync orchestration', () => {
  it('coalesces scheduled and manual requests for the same budget until completion', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const syncBudget = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const { jobs, orchestrator } = setup(syncBudget);
    const original = orchestrator.startBudgetSyncJob('budget', 'scheduled').job;
    expect(orchestrator.startBudgetSyncJob('budget').job.id).toBe(original.id);
    expect(jobs.createJob).toHaveBeenCalledExactlyOnceWith({
      budgetId: 'budget',
      type: 'budget_sync',
      metadata: { trigger: 'scheduled' },
    });

    await vi.advanceTimersByTimeAsync(1);
    expect(syncBudget).toHaveBeenCalledExactlyOnceWith('budget');
    expect(orchestrator.startBudgetSyncJob('budget').job.id).toBe(original.id);
    expect(jobs.markJobSucceeded).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(jobs.markJobSucceeded).toHaveBeenCalledExactlyOnceWith(original.id);
    expect(orchestrator.startBudgetSyncJob('budget').job.id).not.toBe(original.id);
  });

  it('records failures and allows the next interval to try again', async () => {
    vi.useFakeTimers();
    const syncBudget = vi.fn().mockRejectedValueOnce(new Error('failed upstream'));
    const { jobs, orchestrator } = setup(syncBudget);
    const { job } = orchestrator.startBudgetSyncJob('budget', 'scheduled');
    await vi.advanceTimersByTimeAsync(1);
    expect(jobs.markJobSucceeded).not.toHaveBeenCalled();
    expect(jobs.markJobFailedIfActive).toHaveBeenCalledExactlyOnceWith(job.id, 'failed upstream');
    expect(orchestrator.startBudgetSyncJob('budget', 'scheduled').job.id).not.toBe(job.id);
  });
});
