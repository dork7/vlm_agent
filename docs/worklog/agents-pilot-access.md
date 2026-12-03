# Agents pilot access

## 2026-12-04

`origin/main` at `19eddaa` already requires explicit credentials for Agents, Properties and Appointments. Every dashboard admin could still operate the installation's shared workspace. The pilot uses one existing shared agency workspace per deployment and grants its dashboard access to pre-provisioned administrators on an explicit allowlist. Agents, Properties, Appointments, Runs and Talk use the same boundary. Pilot User provisioning happens outside the dashboard.

This extends the HTTP Basic access decision recorded for local ticket 17 and retains the release Appointment model covered by #15. The isolated database contains the existing Bot Appointment collection and indexes. The release Calendar, SIP API and Agent Bot engine share that model. The rollout owner still needs to decide whether to ship the separate owner-scoped workflow, approve its access mapping, and decide how to reconcile any historical or duplicate bookings before enabling that workflow. [Local dashboard ticket 17](../../.scratch/voice-notes-bot/issues/17-decide-dashboard-access-beyond-localhost.md) · [Dashboard access ADR](../adr/0010-dashboard-access-and-property-workspace.md) · [#15 compatibility evidence](../market/appointment-compatibility.md) · [Issue #16](https://github.com/dork7/vlm_agent/issues/16)

### Provision and verify a synthetic pilot

1. Have the deployment owner approve the pilot identifier and named operators. Use a dedicated HTTPS origin, a MongoDB service credential limited to `vlm_pilot_<id>`, and a physical Dataset root writable only by the service account or provisioning administrator. Use a separate service working directory or set a separate `MARKDOWN_DIR`. Use only synthetic Dataset files, logs and Appointments for verification. Use sandbox Telegram and model credentials, and leave the optional property voice, LiveKit and Task Assignment settings blank for a console-only verification.
2. Set `AGENTS_PILOT_ID` to the approved identifier (for example, `alpha`), `AGENTS_PILOT_DATASET_ROOT` to the absolute physical root, and `MONGODB_DB` to `vlm_pilot_alpha` or leave it unset. The app uses the `alpha` subdirectory. Configure the required application variables as in `.env.example`.
3. Provision each named operator offline with a unique strong password using the existing User creator. Supply `MONGODB_URI`, `MONGODB_DB=vlm_pilot_alpha`, `PILOT_OPERATOR_USERNAME` and `PILOT_OPERATOR_PASSWORD` through the provisioning environment and run this from the checkout. Capture the returned ID and pass the password to that operator through the approved secret channel.

   ```sh
   npx tsx -e '
   import { connectDatabase } from "./src/db.ts";
   import { createUser } from "./src/users.ts";
   void (async () => {
     const { MONGODB_URI, MONGODB_DB, PILOT_OPERATOR_USERNAME, PILOT_OPERATOR_PASSWORD } = process.env;
     if (!MONGODB_URI || !/^vlm_pilot_[a-z0-9][a-z0-9-]{0,31}$/.test(MONGODB_DB ?? "") ||
         !PILOT_OPERATOR_USERNAME || !PILOT_OPERATOR_PASSWORD) throw new Error("Set the four provisioning variables.");
     const db = await connectDatabase(MONGODB_URI, MONGODB_DB);
     try {
       console.log(String(await createUser(db, {
         username: PILOT_OPERATOR_USERNAME,
         password: PILOT_OPERATOR_PASSWORD,
         isAdmin: true,
       })));
     } finally {
       await db.close();
     }
   })().catch((error) => { console.error(error.message); process.exitCode = 1; });'
   ```

4. Set `AGENTS_PILOT_OPERATOR_IDS` to the comma-separated IDs of the approved operators, start the pilot, and verify through its HTTPS origin. Anonymous requests should return `401`. A valid admin excluded from the allowlist should receive `403` on the pilot dashboard. An authorized operator should be able to edit a synthetic Agent Bot, see its Dataset, and open its direct log and Appointment URLs. If verifying a second pilot, check that valid credentials for that pilot cannot use those direct URLs in its deployment, even with the IDs. Confirm the affected records after the write checks. Record status codes and the revision, with credentials and Customer content omitted.
5. To revoke access, remove the operator's ID from the deployment configuration and restart, or revoke the User's admin status in its pilot database. If revoking the last operator or rolling back the pilot deployment, take its route offline and stop the service while retaining its isolated storage for review.

The regression test received `200` for an unlisted administrator's `GET /agents` on `origin/main` and `403` with the pilot boundary. The focused tests use two synthetic operators on two databases in a local MongoDB replica set. Run them with `npm test -- test/agents/pilot.test.ts test/agents/appointment-compatibility.test.ts test/agents/http.test.ts test/property-workspace.test.ts`. Hosted verification and the owner-scoped rollout decisions from #15 remain pending.
