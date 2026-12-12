import { mountAccessBoundary } from './auth/mountAccessBoundary.js';
import { createHttpAuth, principalOf } from './auth/httpAuth.js';
import { StaticCredentialProvider } from './auth/principals.js';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import cors from 'cors';
import dotenv from 'dotenv';
import { validateEnv } from './infra/env.js';
import { createLogger, setLogger } from './infra/logger.js';
import rateLimit from 'express-rate-limit';
import { DatabaseAdapter } from './infra/DatabaseAdapter.js';
import { runMigrations } from './infra/migrations.js';
import { ActualBudgetAdapter } from './infra/ActualBudgetAdapter.js';
import { createAIAdapter } from './infra/ai/createAIAdapter.js';
import { SuggestionRepository } from './infra/repositories/SuggestionRepository.js';
import { TransactionRequestRepository } from './infra/repositories/TransactionRequestRepository.js';
import { TransactionWriteService } from './services/TransactionWriteService.js';
import { AuditRepository } from './infra/repositories/AuditRepository.js';
import { PayeeCacheRepository } from './infra/repositories/PayeeCacheRepository.js';
import { PayeeMergeClusterRepository } from './infra/repositories/PayeeMergeClusterRepository.js';
import { PayeeMergeClusterMetaRepository } from './infra/repositories/PayeeMergeClusterMetaRepository.js';
import { PayeeMergeHiddenGroupRepository } from './infra/repositories/PayeeMergeHiddenGroupRepository.js';
import { PayeeMergePayeeSnapshotRepository } from './infra/repositories/PayeeMergePayeeSnapshotRepository.js';
import { JobRepository } from './infra/repositories/JobRepository.js';
import { JobStepRepository } from './infra/repositories/JobStepRepository.js';
import { JobEventRepository } from './infra/repositories/JobEventRepository.js';
import { SnapshotService } from './services/SnapshotService.js';
import { SuggestionService } from './services/SuggestionService.js';
import { SyncService } from './services/SyncService.js';
import { JobService } from './services/JobService.js';
import { JobEventBus } from './services/JobEventBus.js';
import { JobOrchestrator } from './services/JobOrchestrator.js';
import { JobTimeoutService } from './services/JobTimeoutService.js';
import { PayeeMergeService } from './services/PayeeMergeService.js';
import { createApiRouter } from './api/index.js';
import { createErrorHandler, notFoundHandler } from './api/errorHandler.js';
import { getSyncHealth } from './api/syncHealth.js';
import { startScheduler } from './scheduler/SyncScheduler.js';
import { SyncScheduler } from './scheduler/SyncScheduler.js';
import { IntegrationService } from './services/IntegrationService.js';
import { createIntegrationRouter } from './api/integrationRoutes.js';
import { closeHttpServer } from './infra/closeHttpServer.js';
import type { Request, Response, NextFunction } from 'express';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load environment variables
dotenv.config();

// Validate environment (fail-fast)
const env = validateEnv();

// Initialize logger
const loggerInstance = createLogger(env);
setLogger(loggerInstance);

// Initialize infrastructure adapters (P6 - dependency discipline)
const db = new DatabaseAdapter(env);
await runMigrations(env);
const actualBudget = new ActualBudgetAdapter(env);
const aiAdapter = createAIAdapter(env);
const aiConfigured = aiAdapter.isConfigured();

// Initialize repositories
const suggestionRepo = new SuggestionRepository(db);
const auditRepo = new AuditRepository(db);
const payeeCache = new PayeeCacheRepository(db);
const payeeMergeClusterRepo = new PayeeMergeClusterRepository(db);
const payeeMergeClusterMetaRepo = new PayeeMergeClusterMetaRepository(db);
const payeeMergePayeeSnapshotRepo = new PayeeMergePayeeSnapshotRepository(db);
const payeeMergeHiddenGroupRepo = new PayeeMergeHiddenGroupRepository(db);
const jobRepo = new JobRepository(db);
const jobStepRepo = new JobStepRepository(db);
const jobEventRepo = new JobEventRepository(db);
const jobEventBus = new JobEventBus();

// Initialize services
const snapshotService = new SnapshotService(actualBudget, auditRepo, suggestionRepo);
const suggestionService = new SuggestionService(
  actualBudget,
  aiAdapter,
  suggestionRepo,
  auditRepo,
  payeeCache
);
const syncService = new SyncService(actualBudget, suggestionRepo, auditRepo);
const jobService = new JobService(jobRepo, jobStepRepo, jobEventRepo, jobEventBus);
const payeeMergeService = new PayeeMergeService(
  actualBudget,
  payeeMergeClusterRepo,
  payeeMergeClusterMetaRepo,
  payeeMergePayeeSnapshotRepo,
  payeeMergeHiddenGroupRepo,
  aiAdapter,
  auditRepo
);
const jobOrchestrator = new JobOrchestrator(
  jobService,
  syncService,
  suggestionService,
  snapshotService,
  payeeMergeService
);
const jobTimeoutService = new JobTimeoutService(jobRepo, jobStepRepo, jobService);

// Initialize Actual Budget connection
await actualBudget.initialize();

const app = express();

const integrationService = new IntegrationService(
  actualBudget,
  auditRepo,
  jobService,
  env.ACTUAL_BUDGET_ID
);
const packageInfo = JSON.parse(
  await readFile(
    path.resolve(
      __dirname,
      env.NODE_ENV === 'production' ? '../../package.json' : '../package.json'
    ),
    'utf-8'
  )
) as { version: string };
const auth = createHttpAuth({
  mode: env.AUTH_MODE,
  origins: env.AUTH_ALLOWED_ORIGINS,
  secureCookie: env.AUTH_COOKIE_SECURE,
  ttlSeconds: env.AUTH_SESSION_TTL_SECONDS,
  provider: new StaticCredentialProvider(env.AUTH_CREDENTIALS_JSON),
  audit: (eventType, principalId) =>
    auditRepo.log({ eventType, entityType: 'principal', entityId: principalId ?? 'anonymous' }),
});
mountAccessBoundary(
  app,
  auth,
  createIntegrationRouter(integrationService, {
    enabled: env.MACHINE_API_ENABLED,
    auth,
    version: packageInfo.version,
    writer: new TransactionWriteService(
      actualBudget,
      new TransactionRequestRepository(db),
      auditRepo,
      jobService,
      env.ACTUAL_BUDGET_ID
    ),
  })
);

// Middleware
if (env.AUTH_MODE === 'legacy') app.use(cors());
app.use(express.json());

const apiLimiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  max: env.RATE_LIMIT_MAX_REQUESTS,
  standardHeaders: true,
  legacyHeaders: false,
});

// Only rate-limit API traffic so Vite dev asset requests don't get throttled.
app.use('/api', apiLimiter);

// Request logging middleware
app.use((req: Request, res: Response, next: NextFunction) => {
  loggerInstance.info('Incoming request', {
    principalId: principalOf(res)?.id,
    method: req.method,
    path: req.path,
    ip: req.ip,
  });
  next();
});

// Health check endpoint
app.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Monitoring only: never make liveness/readiness depend on upstream sync freshness.
app.get('/health/sync', (_req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store');
  try {
    const latest = jobRepo.getLastBudgetSyncSuccess(env.ACTUAL_SYNC_ID || env.ACTUAL_BUDGET_ID);
    const maxAgeMinutes = env.SYNC_MAX_AGE_MINUTES ?? env.SYNC_INTERVAL_MINUTES * 3;
    const status = getSyncHealth(latest, maxAgeMinutes);
    return res.status(status === 'fresh' ? 200 : 503).json({ status });
  } catch {
    return res.status(503).json({ status: 'unavailable' });
  }
});

// Readiness endpoint
app.get('/ready', async (_req: Request, res: Response) => {
  try {
    db.queryOne('SELECT 1 as ok');
    if (!integrationService.isReady()) {
      return res.status(503).json({ status: 'not-ready' });
    }
    res.json({ status: 'ready' });
  } catch {
    res.status(503).json({ status: 'not-ready' });
  }
});

// Mount API routes
const apiRouter = createApiRouter({
  suggestionService,
  syncService,
  jobService,
  jobOrchestrator,
  jobEventBus,
  auditRepo,
  actualBudget,
  payeeMergeService,
  defaultBudgetId: env.ACTUAL_SYNC_ID || env.ACTUAL_BUDGET_ID || null,
  aiConfigured,
  aiBackend: aiAdapter.getBackendName(),
  aiCapabilities: aiAdapter.getCapabilities(),
});
app.use('/api', apiRouter);

if (env.NODE_ENV === 'production') {
  const uiDistPath = path.resolve(__dirname, '../ui');
  app.use(express.static(uiDistPath));

  app.get(/.*/, (req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith('/api')) {
      return next();
    }
    res.sendFile(path.join(uiDistPath, 'index.html'));
  });
} else {
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({
    server: { middlewareMode: true },
    appType: 'custom',
  });

  app.use(vite.middlewares);

  app.get(/.*/, async (req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith('/api')) {
      return next();
    }
    try {
      const templatePath = path.resolve(__dirname, 'ui', 'index.html');
      const template = await readFile(templatePath, 'utf-8');
      const html = await vite.transformIndexHtml(req.originalUrl, template);
      res.status(200).set({ 'Content-Type': 'text/html' }).end(html);
    } catch (error) {
      if (error instanceof Error) {
        vite.ssrFixStacktrace(error);
      }
      next(error);
    }
  });
}

// 404 handler
app.use(notFoundHandler);

// Global error handler (P7 - explicit error handling, T046)
app.use(createErrorHandler(env));

let jobTimeoutInterval: ReturnType<typeof setInterval> | null = null;

// Start server
const server = app.listen(env.PORT, () => {
  loggerInstance.info(`Server started`, {
    port: env.PORT,
    nodeEnv: env.NODE_ENV,
  });

  // Start periodic sync scheduler if interval is configured
  const scheduledBudgetId =
    env.SCHEDULED_SYNC_MODE === 'sync-only'
      ? env.ACTUAL_SYNC_ID || env.ACTUAL_BUDGET_ID
      : env.ACTUAL_BUDGET_ID;
  if (startScheduler(env, jobOrchestrator, scheduledBudgetId)) {
    loggerInstance.info('Periodic sync scheduler enabled', {
      intervalMinutes: env.SYNC_INTERVAL_MINUTES,
    });
  }

  // Start job timeout checks
  if (env.JOB_TIMEOUT_MINUTES > 0) {
    const checkIntervalMs = env.JOB_TIMEOUT_CHECK_INTERVAL_MINUTES * 60 * 1000;
    const runTimeoutCheck = () => {
      const { jobsFailed, stepsFailed } = jobTimeoutService.failTimedOutJobs(
        env.JOB_TIMEOUT_MINUTES
      );
      if (jobsFailed > 0 || stepsFailed > 0) {
        loggerInstance.info('Timed out jobs marked failed', {
          timeoutMinutes: env.JOB_TIMEOUT_MINUTES,
          jobsFailed,
          stepsFailed,
        });
      }
    };

    runTimeoutCheck();
    jobTimeoutInterval = setInterval(runTimeoutCheck, checkIntervalMs);
    jobTimeoutInterval.unref?.();

    loggerInstance.info('Job timeout monitor enabled', {
      timeoutMinutes: env.JOB_TIMEOUT_MINUTES,
      checkIntervalMinutes: env.JOB_TIMEOUT_CHECK_INTERVAL_MINUTES,
    });
  }
});

// Graceful shutdown
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  integrationService.stop();
  SyncScheduler.getInstance()?.stop();
  loggerInstance.info('Shutting down gracefully');
  if (jobTimeoutInterval) {
    clearInterval(jobTimeoutInterval);
    jobTimeoutInterval = null;
  }
  try {
    await closeHttpServer(server, () => {
      auth.close();
      jobEventBus.shutdown();
    });
    await integrationService.drain();
    await actualBudget.shutdown();
    db.close();
    loggerInstance.info('Server closed');
    process.exit(0);
  } catch {
    loggerInstance.error('Shutdown failed');
    process.exit(1);
  }
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

export { app };
