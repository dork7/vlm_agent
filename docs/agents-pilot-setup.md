# Agents pilot setup

Operator runbook for an Agents pilot: one existing shared agency workspace per deployment, with dashboard access limited to named, pre-provisioned administrators. Agents, Properties, Appointments, Runs and Talk share this boundary. Pilot User provisioning happens outside the dashboard. Background and decisions: [Dashboard access ADR](adr/0010-dashboard-access-and-property-workspace.md) · [Issue #16](https://github.com/dork7/vlm_agent/issues/16).

## Provision and verify a synthetic pilot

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

## Opt-out marker secret

When a Customer purge removes an opted-out chat's takeover record, it keeps an opt-out marker: an HMAC-SHA256 of bot, channel and chat ID. The HMAC key is the deployment secret `OPT_OUT_MARKER_SECRET` ([#96](https://github.com/dork7/vlm_agent/issues/96)). It must not be stored in the database, because anyone holding both the key and the markers can brute-force a numeric Telegram chat ID. Keep it in the deployment's secret store next to the other credentials. Never commit it, and never use the `.env.example` placeholder in production, where the app refuses it. In development the placeholder counts as unset, so a copied `.env.example` starts.

- **Every pilot and production deployment must set `NODE_ENV=production`.** Only then does the app refuse to start without the secret or with the placeholder.
- **New deployment:** generate a key with `openssl rand -hex 32` and set `OPT_OUT_MARKER_SECRET`. It must be at least 32 characters.
- **Existing deployment (markers made before #96):** those markers were keyed by a random salt stored in `agentSettings` under `_id: "opt-out-marker-salt"`. A marker cannot be re-keyed, because it no longer holds the chat ID. So the stored salt becomes the secret:
  1. Before upgrading, read the salt through the approved database credential. Do not paste it into a ticket, chat or log:
     ```sh
     mongosh "$MONGODB_URI/$MONGODB_DB" --quiet --eval 'print(db.agentSettings.findOne({ _id: "opt-out-marker-salt" })?.value ?? "none")'
     ```
     If it prints `none`, treat this as a new deployment.
  2. Store that value as `OPT_OUT_MARKER_SECRET` in the deployment secret store, then deploy and restart.
  3. On startup the app checks that the secret matches the stored salt, then deletes the stored copy and logs `Opt-out marker salt moved to OPT_OUT_MARKER_SECRET`. Confirm with `db.agentSettings.countDocuments({ _id: "opt-out-marker-salt" })`, which should return `0`. Existing opt-outs stay in force.
  4. If the secret does not match and markers exist, startup fails with `OPT_OUT_MARKER_SECRET does not match the opt-out marker salt...` and nothing is changed. Starting with a different key would silently lift every kept opt-out. If the database has no markers, an unused stored salt is deleted and the new secret is used.
  5. Database backups taken before the migration still contain the salt. Restrict or expire them under the backup policy. The key cannot be rotated without losing existing opt-outs.
- **Changed, mistyped or missing key after startup:** `agentSettings` also holds a key check, `_id: "opt-out-marker-check"`. It is an HMAC of a fixed string under the key, not the key itself. While any marker exists, startup fails if the configured key does not match the check, for example after a mistyped or rotated secret or a restart without the secret. Startup also fails if no key is available at all; the app never creates a fresh salt while markers exist. Restore the previous value to start. With no markers, a new key is accepted and the check is rewritten.
- **Local development and tests:** without the secret and outside production, the app warns and falls back to the salt stored in the database, as before #96. That fallback is refused while markers exist that were made with a secret.

The same key also produces a keyed subject reference on a purge audit entry while the entry is `incomplete`. A rerun of the purge uses that reference to find the entry, links to it (`completes` on the rerun, `completedBy` and `completedAt` on the original), marks it `complete`, and removes the reference. Incomplete entries written before #96 carry no reference and stay as they are.
