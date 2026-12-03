# Task Assignment pilot policy

The policy starts from PR #56 at `ff3a7b5f4e24367d44171bbf40b07db93b7eb015`. The owner accepted the administrator-managed signup recommendation in Item 9 and deferred per-Owner caps on Tasks, Lists and People until usage data is available.

- Hosted and production deployments default to allowlisted signup and reject an explicit `SIGNUP_MODE=open`. Loopback development supports open signup and the optional no-login preview. Existing Owner records still authenticate.
- The existing authentication flow checks a new Owner's eligibility both when requesting a magic link and when redeeming it. HTTP tests cover uniform responses, approval, existing Owners, and a link issued before the switch to allowlisted signup. A workflow test creates more than a page of Tasks, Lists and People as a pilot Owner.
- The candidate has an environment example and no checked-in hosting manifest. The [pilot runbook](../../README.md#task-assignment-pilot) records the hosted configuration, rollout smoke tests and weekly read-only MongoDB counts. The operator owns those steps and the post-pilot decision on caps.
