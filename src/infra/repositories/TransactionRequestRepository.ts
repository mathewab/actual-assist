import type { DatabaseAdapter } from '../DatabaseAdapter.js';

export class TransactionRequestRepository {
  constructor(private db: DatabaseAdapter) {}

  claim(operationId: string, payloadHash: string) {
    const created =
      this.db.execute(
        'INSERT OR IGNORE INTO integration_transaction_requests (operation_id, payload_hash) VALUES (?, ?)',
        [operationId, payloadHash]
      ) === 1;
    const row = this.db.queryOne<{ payload_hash: string; transaction_id: string | null }>(
      'SELECT payload_hash, transaction_id FROM integration_transaction_requests WHERE operation_id = ?',
      [operationId]
    );
    if (!row) throw new Error('Unable to retrieve transaction request');
    return {
      created,
      matches: row.payload_hash === payloadHash,
      transactionId: row.transaction_id,
    };
  }

  find(operationId: string) {
    return this.db.queryOne<{ payload_hash: string; transaction_id: string | null }>(
      'SELECT payload_hash, transaction_id FROM integration_transaction_requests WHERE operation_id = ?',
      [operationId]
    );
  }

  complete(operationId: string, transactionId: string): void {
    this.db.execute(
      'UPDATE integration_transaction_requests SET transaction_id = ? WHERE operation_id = ?',
      [transactionId, operationId]
    );
  }
}
