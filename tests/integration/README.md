# Bosun integration harness

From the repository root, run `bun install` and `bun test tests/integration`.
The Blacksmith CI test step includes this suite.

Two scripted bosund fixtures publish signed and encrypted records to an
in-process relay over queued JSON text frames. The relay retains the envelopes
and their chain heads. A headless client verifies, decrypts, and applies records
using the protocol package. Tests control delivery to exercise disconnects,
gaps, competing appends, and hash-chain alerts without timers or model calls.

The relay fixture pins the genesis writer, drives catch-up across pages and
epochs, then enables live fanout. Connection setup sends an empty mailbox
boundary. The not-delivered and stalled cases are pending until the task
dispatcher is available.

`replicas/` starts several real API and relay processes behind a load balancer.
It needs PostgreSQL and Redis and is skipped without them. See
[Running several replicas](../../docs/high-availability.md#tests).
