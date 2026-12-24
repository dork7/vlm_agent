import { renderTable } from "./routing-replay.ts";

/** `npm run replay:routing`: prints the deterministic replay table for docs/market/listing-routing.md. Synthetic, offline. */
console.log(renderTable());
