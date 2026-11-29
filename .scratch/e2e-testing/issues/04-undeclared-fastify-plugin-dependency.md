# `fastify-plugin` is imported but not declared in package.json

Status: needs-triage

## Reproduction

1. `grep -n fastify-plugin package.json`: no match.
2. `src/realtime/websocket.ts:4` has `import fp from "fastify-plugin";`.
3. `npm ls fastify-plugin` shows it only as a transitive dependency of `@fastify/websocket`.

## Expected

Every package the source imports directly appears in `dependencies`.

## Actual

The import resolves only because npm hoists `fastify-plugin` out of `@fastify/websocket`. Any of these breaks startup and 17 test files with `Cannot find package 'fastify-plugin'`: a stricter installer (pnpm, or Yarn PnP), a `@fastify/websocket` release that drops the dependency, or a stale `node_modules`. During Run 2 the working checkout's `node_modules` predated `@fastify/websocket`, so 18 test files failed and typecheck failed until a clean `npm ci`.

Fix: `npm install fastify-plugin` so it is declared explicitly.
