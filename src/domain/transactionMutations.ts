import { createHash } from 'node:crypto';

export const transactionDigest = (data: unknown) =>
  createHash('sha256').update(JSON.stringify(data)).digest('hex');

export type TransactionTarget = { accountId: string; transactionId: string; date: string };

export type TransactionPatch = {
  date?: string;
  amountMinor?: number;
  payeeId?: string;
  categoryId?: string;
  notes?: string;
};

export type ExistingTransaction = {
  id: string;
  account: string;
  date: string;
  amount: number;
  payee?: string | null;
  category?: string | null;
  notes?: string | null;
  imported_id?: string | null;
  imported_payee?: string | null;
  cleared?: boolean;
  reconciled?: boolean;
  transfer_id?: string | null;
  is_parent?: boolean;
  is_child?: boolean;
  parent_id?: string | null;
  subtransactions?: unknown[];
  starting_balance_flag?: boolean;
  tombstone?: boolean;
  schedule?: string | null;
  raw_synced_data?: string | null;
};

export const isOrdinaryTransaction = (row: ExistingTransaction) =>
  row.reconciled === false &&
  !row.transfer_id &&
  !row.is_parent &&
  !row.is_child &&
  !row.parent_id &&
  !row.subtransactions?.length &&
  !row.starting_balance_flag &&
  !row.tombstone &&
  !row.schedule &&
  !row.raw_synced_data &&
  ((!row.imported_id && !row.imported_payee) ||
    (typeof row.imported_id === 'string' &&
      /^actual-assist-mcp:[a-f0-9]{64}$/.test(row.imported_id)));

export const transactionRevision = (row: ExistingTransaction) =>
  transactionDigest(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)));

export const createPayloadHash = (
  account: string,
  date: string,
  amount: number,
  payee: string | null | undefined,
  category: string | null | undefined,
  notes: string | null | undefined
) => transactionDigest([account, date, amount, payee, category, notes ?? '']);

export type ExistingMutation = TransactionTarget & {
  revision: string;
  patch?: TransactionPatch;
  original?: { operationId: string; payloadHash: string };
};

export type MutationError =
  'INVALID_TARGET' | 'STALE_TRANSACTION' | 'POSSIBLE_DUPLICATE' | 'CHECK_REQUIRED' | 'SYNC_PENDING';
