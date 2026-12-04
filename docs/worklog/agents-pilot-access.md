# Agents pilot access

## 2026-12-04

`origin/main` at `19eddaa` already requires explicit credentials for Agents, Properties and Appointments. Every dashboard admin could still operate the installation's shared workspace. The pilot uses one existing shared agency workspace per deployment and grants its dashboard access to pre-provisioned administrators on an explicit allowlist. Agents, Properties, Appointments, Runs and Talk use the same boundary. Pilot User provisioning happens outside the dashboard.

This extends the HTTP Basic access decision recorded for local ticket 17 and retains the release Appointment model covered by #15. The isolated database contains the existing Bot Appointment collection and indexes. The release Calendar, SIP API and Agent Bot engine share that model. The rollout owner still needs to decide whether to ship the separate owner-scoped workflow, approve its access mapping, and decide how to reconcile any historical or duplicate bookings before enabling that workflow. [Local dashboard ticket 17](../../.scratch/voice-notes-bot/issues/17-decide-dashboard-access-beyond-localhost.md) · [Dashboard access ADR](../adr/0010-dashboard-access-and-property-workspace.md) · [#15 compatibility evidence](../market/appointment-compatibility.md) · [Issue #16](https://github.com/dork7/vlm_agent/issues/16)

### Provision and verify a synthetic pilot

The operator steps now live in the durable [Agents pilot setup](../agents-pilot-setup.md) runbook.

The regression test received `200` for an unlisted administrator's `GET /agents` on `origin/main` and `403` with the pilot boundary. The focused tests use two synthetic operators on two databases in a local MongoDB replica set. Run them with `npm test -- test/agents/pilot.test.ts test/agents/appointment-compatibility.test.ts test/agents/http.test.ts test/property-workspace.test.ts`. Hosted verification and the owner-scoped rollout decisions from #15 remain pending.

## 2026-12-04 (review follow-up)

- `/files/*` again sets an explicit `cache-control`: `private, no-store` under a pilot, and the `private, max-age=300` from `origin/main` otherwise. The symlink hardening (`existingDatasetFile`) is unchanged.
- Moved the provisioning steps into `docs/agents-pilot-setup.md` and added a README section so this worklog is no longer the only runbook.
