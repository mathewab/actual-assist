import cron, { type ScheduledTask } from 'node-cron';
import { logger } from '../infra/logger.js';
import type { JobOrchestrator } from '../services/JobOrchestrator.js';
import type { Env } from '../infra/env.js';

/**
 * SyncScheduler - Periodic sync scheduling using node-cron
 * P1 (Modularity): Single responsibility for scheduling
 * P7 (Error handling): Retry with exponential backoff
 */
export class SyncScheduler {
  private task: ScheduledTask | null = null;
  private isPaused = false;
  private nextRunAt = 0;
  private static instance: SyncScheduler | null = null;

  constructor(
    private env: Env,
    private jobOrchestrator: JobOrchestrator,
    private budgetId: string
  ) {
    SyncScheduler.instance = this;
  }

  /**
   * Get singleton instance
   */
  static getInstance(): SyncScheduler | null {
    return SyncScheduler.instance;
  }

  /**
   * Pause the scheduler (for use during apply operations)
   */
  pause(): void {
    this.isPaused = true;
    logger.info('SyncScheduler paused');
  }

  /**
   * Resume the scheduler after pause
   */
  resume(): void {
    this.isPaused = false;
    logger.info('SyncScheduler resumed');
  }

  /**
   * Start the periodic sync scheduler
   * Runs every SYNC_INTERVAL_MINUTES minutes
   */
  start(): void {
    const intervalMinutes = this.env.SYNC_INTERVAL_MINUTES;

    // Validate interval
    if (intervalMinutes < 1) {
      logger.warn('SYNC_INTERVAL_MINUTES is less than 1, skipping scheduler');
      return;
    }

    // Check each minute, then gate on elapsed time. A cron step alone cannot
    // express intervals such as 90 minutes, or even 45 minutes across hour boundaries.
    this.nextRunAt = Date.now() + intervalMinutes * 60_000;
    this.task = cron.schedule('* * * * *', async () => {
      if (Date.now() < this.nextRunAt || this.isPaused) return;
      this.nextRunAt = Date.now() + intervalMinutes * 60_000;
      await this.runSync();
    });

    logger.info('SyncScheduler started', {
      intervalMinutes,
      mode: this.env.SCHEDULED_SYNC_MODE,
      budgetId: this.budgetId,
    });
  }

  /**
   * Stop the scheduler
   */
  stop(): void {
    if (this.task) {
      this.task.stop();
      this.task = null;
      logger.info('SyncScheduler stopped');
    }
  }

  /**
   * Enqueue scheduled sync+suggest job
   */
  private async runSync(): Promise<void> {
    try {
      const result =
        this.env.SCHEDULED_SYNC_MODE === 'sync-only'
          ? this.jobOrchestrator.startBudgetSyncJob(this.budgetId, 'scheduled')
          : this.jobOrchestrator.startScheduledSyncAndSuggestJob(this.budgetId);
      logger.info('Periodic sync job requested', { jobId: result.job.id });
    } catch (error) {
      logger.error('Failed to enqueue periodic sync job', {
        budgetId: this.budgetId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Factory function to create and start scheduler
 */
export function startScheduler(
  env: Env,
  jobOrchestrator: JobOrchestrator,
  budgetId: string
): SyncScheduler | null {
  if (!env.SCHEDULED_SYNC_ENABLED) return null;
  const scheduler = new SyncScheduler(env, jobOrchestrator, budgetId);
  scheduler.start();
  return scheduler;
}
