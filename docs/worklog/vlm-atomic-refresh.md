# Failure-atomic Dataset publication

This follow-up addresses GitHub [#17](https://github.com/dork7/vlm_agent/issues/17) on the tested Properties and Appointments release stack. The existing re-import already checked inputs and preserved stable Listing IDs, but wrote the Listing batch and the Dataset metadata separately.

- MongoDB commits the Listing batch, withdrawals and Dataset metadata in one transaction with majority write concern. A failure during the batch leaves the previous committed inventory available. No row repair or migration is needed after an aborted transaction.
- Each import captures the publication it started from. If a competing import commits before it, the stale request returns HTTP 409 and the operator can reload the Dataset and retry the intended file. An operator property mutation coordinates through the same Dataset document, so remapping retries with the new workspace rows or a stale editor receives a conflict.
- Customer searches and property reads that combine metadata and Listings use one committed snapshot. The imported Listing IDs and existing historical Appointment snapshots retain their meaning.
- MongoDB transactions require a replica set or sharded deployment. The synthetic suites use an isolated single-node replica set. A standalone instance keeps its legacy inventory readable and rejects new Dataset publication with HTTP 503. [MongoDB transaction requirements](https://www.mongodb.com/docs/manual/core/transactions-production-consideration/)

If the import reports a temporary failure, check the published Dataset in the console before retrying. The operation can be interrupted after commit acknowledgement is lost. The uploaded source file is a separate input, so compare it with the intended source before retrying. A source file must still contain at least one valid data row.

## Local verification

The regression suite pauses a transaction after its first database write, reads the previous inventory from a separate session, and forces a real duplicate-key insert failure. The previous metadata and inventory survive and a retry publishes normally. Other cases cover competing refreshes from the same starting revision, a workspace row created during a remap, a search spanning a committed remap, and standalone refusal without loss of legacy inventory.

The broader freshness policy and unavailable-stock handoff remain in [#18](https://github.com/dork7/vlm_agent/issues/18). The hosted Atlas connection and app tier still need rollout verification, along with hosted SIP, audio and Telegram delivery. No voice runtime or live calls ran for this change.
