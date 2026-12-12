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
read client after rollout. No transfers, split requests, edits, deletes,
batch writes or bank actions are in scope.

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
