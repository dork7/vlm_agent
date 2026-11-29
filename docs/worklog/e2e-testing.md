# Worklog: End-to-end testing

## 2026-11-19
- Run 1 on local `9450209` and GitHub `main` `9962960`. Filed #8, #9 and #10. See `.scratch/e2e-testing/report.md`.

## 2026-11-29
- Run 2 on merged `main` `4c4642c`, from an isolated clean `npm ci`. Typecheck passed. `npm test` had 392 passed, 1 failed (#9). Slow tests 3/3. HTTP 17/17. Browser 15 passed, 2 failed (#8, #10). The three open issues still reproduce.
- New local issue `.scratch/e2e-testing/issues/04`: undeclared `fastify-plugin` dependency.
- The working checkout's `node_modules` is stale (no `@fastify/websocket`). Run `npm ci` before testing locally.
