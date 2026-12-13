import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import console from 'node:console';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { URL } from 'node:url';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import api from '@actual-app/api';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createIntegrationRouter } from '../../src/api/integrationRoutes.ts';
import { mountAccessBoundary } from '../../src/auth/mountAccessBoundary.ts';
import { createHttpAuth } from '../../src/auth/httpAuth.ts';
import { StaticCredentialProvider } from '../../src/auth/principals.ts';
import { DatabaseAdapter } from '../../src/infra/DatabaseAdapter.ts';
import { ActualBudgetAdapter } from '../../src/infra/ActualBudgetAdapter.ts';
import { createLogger, setLogger } from '../../src/infra/logger.ts';
import { TransactionRequestRepository } from '../../src/infra/repositories/TransactionRequestRepository.ts';
import { IntegrationService } from '../../src/services/IntegrationService.ts';
import { TransactionWriteService } from '../../src/services/TransactionWriteService.ts';

const executable = process.env.ACTUAL_TEST_SERVER_BIN;
assert.ok(
  executable,
  'Provide the pinned 26.12.0 actual-server executable in ACTUAL_TEST_SERVER_BIN'
);
const root = await mkdtemp(tmpdir() + '/actual-assist-mutations-');
const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const port = probe.address().port;
probe.close();
await once(probe, 'close');
const url = 'http://127.0.0.1:' + port;
for (const dir of ['server', 'user']) await mkdir(root + '/' + dir);
const syncServer = spawn(executable, [], {
  cwd: root,
  env: {
    PATH: process.env.PATH,
    ACTUAL_HOSTNAME: '127.0.0.1',
    ACTUAL_PORT: String(port),
    ACTUAL_SERVER_FILES: root + '/server',
    ACTUAL_USER_FILES: root + '/user',
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});
// The isolated server cannot use credentials or a URL from the caller.
process.on('exit', () => syncServer.kill());
const deadline = setTimeout(() => {
  syncServer.kill();
  process.exitCode = 1;
  console.error('Synthetic round trip timed out');
}, 30_000);
deadline.unref();
const password = 'fixture-password-not-for-production';
const day = '2026-12-12';
const paths = ['seed', 'assistance', 'verify'].map((name) => root + '/' + name);
for (const dir of paths) await mkdir(dir, { recursive: true });
let bootstrap;
for (let i = 0; i < 100; i++) {
  try {
    bootstrap = await globalThis.fetch(url + '/account/bootstrap', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    break;
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
assert.equal(bootstrap?.status, 200);
await api.init({ dataDir: paths[0], serverURL: url, password });
let aid, other, payee, cat, existing, reconciled;
await api.runImport('Synthetic mutation test', async () => {
  aid = await api.createAccount({ name: 'Synthetic one', offbudget: false, closed: false });
  other = await api.createAccount({ name: 'Synthetic two', offbudget: false, closed: false });
  payee = await api.createPayee({ name: 'Synthetic payee' });
  const group = await api.createCategoryGroup({ name: 'Synthetic group', is_income: false });
  cat = await api.createCategory({
    name: 'Synthetic category',
    group_id: group,
    is_income: false,
    hidden: false,
  });
  existing = randomUUID();
  reconciled = randomUUID();
  await api.addTransactions(aid, [
    { id: existing, account: aid, date: day, amount: -1234, category: cat, payee, cleared: false },
    {
      id: reconciled,
      account: aid,
      date: day,
      amount: -5678,
      category: cat,
      payee,
      cleared: true,
      reconciled: true,
    },
  ]);
});
const files = await api.getBudgets();
const file = files.find((f) => f.name === 'Synthetic mutation test' && f.groupId);
assert.ok(file?.groupId);
await api.shutdown();

const env = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'warn',
  DATA_DIR: paths[1],
  SQLITE_DB_PATH: root + '/requests.db',
  ACTUAL_SERVER_URL: url,
  ACTUAL_PASSWORD: password,
  ACTUAL_BUDGET_ID: file.id,
  ACTUAL_SYNC_ID: file.groupId,
};
setLogger(createLogger(env));
const db = new DatabaseAdapter(env);
const budget = new ActualBudgetAdapter(env);
await budget.initialize();
const audit = { log: () => {} };
const jobs = {
  createJob: () => ({ id: randomUUID() }),
  markJobRunning() {},
  markJobSucceeded() {},
  markJobFailed() {},
};
const writer = new TransactionWriteService(
  budget,
  new TransactionRequestRepository(db),
  audit,
  jobs,
  file.id
);
const tokens = {
  all: 'all-fixture-key-xxxxxxxxxxxxxxxxxxxxxxx',
  update: 'update-fixture-key-xxxxxxxxxxxxxxxxxxxxxxx',
  read: 'read-fixture-key-xxxxxxxxxxxxxxxxxxxxxxx',
};
const auth = createHttpAuth({
  mode: 'enforced',
  origins: ['http://fixture.invalid'],
  secureCookie: false,
  ttlSeconds: 3600,
  audit: () => {},
  provider: new StaticCredentialProvider([
    {
      id: 'all',
      token: tokens.all,
      role: 'reader',
      transactionCreateAccounts: [aid],
      transactionUpdateAccounts: [aid],
      transactionDeleteAccounts: [aid],
      transactionUndoAccounts: [aid],
    },
    {
      id: 'update',
      token: tokens.update,
      role: 'reader',
      transactionUpdateAccounts: [aid],
      transactionUndoAccounts: [aid],
    },
    { id: 'read', token: tokens.read, role: 'operator' },
  ]),
});
const app = express();
mountAccessBoundary(
  app,
  auth,
  createIntegrationRouter(new IntegrationService(budget, audit, jobs, file.id), {
    enabled: true,
    auth,
    version: 'test',
    writer,
  })
);
const listener = app.listen(0, '127.0.0.1');
await once(listener, 'listening');
const clients = {};
for (const [name, token] of Object.entries(tokens)) {
  const client = new Client({ name, version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(
      new URL('http://127.0.0.1:' + listener.address().port + '/mcp'),
      { requestInit: { headers: { Authorization: 'Bearer ' + token } } }
    )
  );
  clients[name] = client;
}
const invoke = async (name, args, who = 'all', wantError) => {
  const result = await clients[who].callTool({ name, arguments: args });
  if (wantError) {
    assert.ok(result.isError, name + ' expected failure: ' + JSON.stringify(result));
    if (typeof wantError === 'string') assert.match(JSON.stringify(result), new RegExp(wantError));
    return;
  }
  assert.ok(!result.isError, name + ': ' + JSON.stringify(result));
  assert.ok(result.structuredContent);
  return result.structuredContent;
};
try {
  const tools = (await clients.update.listTools()).tools.map((t) => t.name);
  assert.ok(
    tools.includes('update_transaction') &&
      tools.includes('undo_transaction') &&
      !tools.includes('delete_transaction') &&
      !tools.includes('create_transaction')
  );
  assert.ok(!(await clients.read.listTools()).tools.some((t) => t.name.endsWith('_transaction')));
  const locator = { accountId: aid, date: day, transactionId: existing };
  const { revision } = await invoke('preview_transaction', locator);
  await invoke('preview_transaction', { ...locator, accountId: other }, 'all', 'FORBIDDEN');
  await invoke(
    'preview_transaction',
    { ...locator, transactionId: reconciled },
    'all',
    'INVALID_TARGET'
  );
  const patch = {
    ...locator,
    revision,
    requestId: randomUUID(),
    patch: { notes: 'fixture approved' },
  };
  await invoke('update_transaction', patch, 'read', true);
  await invoke('update_transaction', patch, 'update');
  const retry = await invoke('update_transaction', patch, 'update');
  assert.equal(retry.replayed, true);
  await invoke(
    'update_transaction',
    { ...patch, patch: { notes: 'changed replay' } },
    'update',
    'REQUEST_CONFLICT'
  );
  await invoke(
    'delete_transaction',
    { ...locator, revision, requestId: randomUUID() },
    'all',
    'STALE_TRANSACTION'
  );
  const afterEdit = await invoke('preview_transaction', locator);
  assert.equal(afterEdit.notes, 'fixture approved');
  const deleteRequest = { ...locator, revision: afterEdit.revision, requestId: randomUUID() };
  await invoke('delete_transaction', deleteRequest, 'update', true);
  await invoke('delete_transaction', deleteRequest);
  assert.equal((await invoke('delete_transaction', deleteRequest)).replayed, true);
  await invoke('preview_transaction', locator, 'all', 'INVALID_TARGET');
  const createArgs = {
    accountId: aid,
    date: day,
    amountMinor: -2499,
    payeeId: payee,
    categoryId: cat,
    requestId: randomUUID(),
  };
  const created = await invoke('create_transaction', createArgs);
  const undoTarget = { ...locator, transactionId: created.transactionId };
  const undoPreview = await invoke('preview_transaction', undoTarget);
  const undoArgs = {
    ...undoTarget,
    revision: undoPreview.revision,
    originalRequestId: createArgs.requestId,
    requestId: randomUUID(),
  };
  await invoke('undo_transaction', undoArgs, 'update', 'INVALID_TARGET');
  await invoke('undo_transaction', undoArgs);
  assert.equal((await invoke('undo_transaction', undoArgs)).replayed, true);
  await invoke('create_transaction', createArgs, 'all', 'CHECK_REQUIRED');
  const retainedCreate = { ...createArgs, requestId: randomUUID(), amountMinor: -987 };
  const retained = await invoke('create_transaction', retainedCreate);
  const retainedLocator = { ...locator, transactionId: retained.transactionId };
  const retainedPreview = await invoke('preview_transaction', retainedLocator);
  await invoke('update_transaction', {
    ...retainedLocator,
    revision: retainedPreview.revision,
    requestId: randomUUID(),
    patch: { amountMinor: -988, date: '2026-12-13' },
  });
  const retainedMoved = { ...retainedLocator, date: '2026-12-13' };
  const movedPreview = await invoke('preview_transaction', retainedMoved);
  assert.equal(movedPreview.amountMinor, -988);
  await invoke(
    'undo_transaction',
    {
      ...retainedMoved,
      revision: movedPreview.revision,
      originalRequestId: retainedCreate.requestId,
      requestId: randomUUID(),
    },
    'all',
    'STALE_TRANSACTION'
  );
  for (const client of Object.values(clients)) await client.close();
  listener.closeAllConnections();
  listener.close();
  await budget.shutdown();
  db.close();
  await api.init({ dataDir: paths[2], serverURL: url, password });
  await api.downloadBudget(file.groupId);
  const rows = await api.getTransactions(aid, day, '2026-12-13');
  assert.ok(!rows.some(({ id }) => id === existing || id === created.transactionId));
  assert.ok(
    rows.some(
      ({ id, amount, date }) =>
        id === retained.transactionId && amount === -988 && date === '2026-12-13'
    )
  );
  assert.ok(rows.some(({ id }) => id === reconciled));
  await api.shutdown();
  const exited = once(syncServer, 'exit');
  syncServer.kill();
  await exited;
  clearTimeout(deadline);
  await rm(root, { recursive: true, force: true });
  console.log('Synthetic MCP + Actual server round trip passed');
} catch (error) {
  console.error(error);
  listener.closeAllConnections();
  listener.close();
  process.exitCode = 1;
  await budget.shutdown();
  syncServer.kill();
  clearTimeout(deadline);
}
