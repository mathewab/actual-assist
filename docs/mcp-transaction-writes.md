# Scoped MCP transaction creation

Keep the existing read surface and UI operator role unchanged. Store optional
machine permissions on each named credential; lacking an explicit grant means
no writes, including for existing UI operators. The first grant is
`transaction:create`, limited to listed account UUIDs. Require a bearer
credential, never a UI session, for the write tool. Do not enable writes for
the existing ChatGPT read credential.

Clients must present the complete transaction to their user for approval
before invoking the write tool. This is a client policy, not proof that the
server independently obtained consent. The token is the server-side authority.
Use a stable UUID request key for retries. Serialize through the existing SDK
queue; identify a prior attempt using a namespaced, payload-bound import
marker. Refuse likely duplicates rather than merge or edit an existing entry.
Report a sync failure separately from successful creation. Do not log
transaction fields or credentials in audit/job metadata.

Validate authorization via real MCP HTTP, synthetic Actual SDK and server
round-trip, then release and stage through GitOps with no production token
grant or live transaction until separately configured. Check the existing
read client after rollout. No transfers, split requests, batch writes or bank actions are in scope.
Update, delete, and undo are separately scoped below.

A credential with role `reader` and no extra field remains read-only. To grant
one client write access, give it a separate bearer secret and configure:

```json
{
  "id": "transaction-client",
  "token": "<secret-manager-generated-token>",
  "role": "reader",
  "transactionCreateAccounts": ["11111111-1111-4111-8111-111111111111"]
}
```

This adds create access only to the named accounts; it does not narrow the
client's existing budget-wide read access. Remove the field and reload
credentials to revoke writes. Keep the persistent app volume: a durable
request record plus an Actual import marker allow a same-key retry to verify a
previous write without issuing a second one. If an attempt cannot be verified,
review the budget before using a fresh key. Do not reuse a key to change any
fields. The narrow write route deliberately does not run rules or create
transfers, payees, or split transactions. The public SDK add method does run
rules; the single-purpose adapter therefore uses a pinned SDK batch primitive
with only one add operation and transfers/category learning explicitly off.
Before changing the SDK pin, rerun the synthetic server round-trip with a
conflicting category rule and verify the exact user-approved category survives.

## Updates, deletions, and undo

The independent optional account allowlists are `transactionUpdateAccounts`,
`transactionDeleteAccounts`, and `transactionUndoAccounts`. Credentials
without these fields are unchanged. The MCP exposes:

- `preview_transaction`: read one eligible row from the local cache and
  produce its revision. Show the exact row and proposed change to your user.
- `update_transaction`: change just the selected date, amount, existing payee,
  visible category, or notes. You cannot move it to another account or change
  its clearing state.
- `delete_transaction`: remove one explicitly reviewed eligible transaction.
- `undo_transaction`: reverse an original **create** by the same principal,
  using its original request ID. Refuses an edited or cleared entry. It is not
  global Actual Undo, and does not undo an update or restore a deletion.

Each write accepts a separate stable UUID and the review revision. Reuse a
request ID only for an identical retry. Existing machine IDs (including those
with revoked tokens) must not be reassigned to different clients. Transfers,
splits, scheduled entries, reconciled entries, starting balances, and imported
bank rows are excluded. No rule, payee, accounting-transfer or bank actions
are exposed. A completed mutation replay acknowledges the original operation;
it is not a read of current state. A retry of an undone create never reinserts
it. The journal contains hashes and IDs only, not transaction fields.

Mutations use one application-side SDK queue and sync before checking the
revision and after applying the edit. Actual does not expose a server-side
compare-and-swap operation. Avoid concurrent editing in other Actual clients
while a mutation is running. If sync or verification is ambiguous, a repeat
does not apply the write again; inspect the Actual UI before any fresh attempt.
Resume scheduled sync normally; do not enable production write allowlists
for existing read-only clients.


For a full local check, use a freshly installed `@actual-app/sync-server@26.12.0`
binary and run from the repo root:

```sh
ACTUAL_TEST_SERVER_BIN=/absolute/path/to/actual-server \
  node --import tsx tests/manual/mcp-transaction-roundtrip.mjs
```

The smoke test starts an isolated loopback server, creates a synthetic budget,
calls the real MCP HTTP routes, and verifies the result from a fresh SDK
download. It never uses production URLs, tokens, or budget data.
