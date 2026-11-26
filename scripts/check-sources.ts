// Runs one search against every source and prints what came back, without
// touching the database. Use it to see which source is broken and why:
//   npm run check:sources
// Exits 1 when any source fails, so it can also run in CI.
import "./_env";
import { blocketAdapter } from "../lib/blocket";
import { traderaAdapter } from "../lib/tradera";
import { musikborsenAdapter } from "../lib/musikborsen";
import { guitargeeksAdapter } from "../lib/guitargeeks";
import { dlxmusicAdapter } from "../lib/dlxmusic";
import { halkansAdapter } from "../lib/halkans";
import { gearloopAdapter } from "../lib/gearloop";
import type { Adapter } from "../lib/sources";

const ADAPTERS: Adapter[] = [
  blocketAdapter,
  traderaAdapter,
  musikborsenAdapter,
  guitargeeksAdapter,
  dlxmusicAdapter,
  halkansAdapter,
  gearloopAdapter,
];

// Common enough that every source should have a few.
const QUERIES = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ["Fender Stratocaster", "Gibson Les Paul"];

async function main() {
  let failed = 0;
  for (const adapter of ADAPTERS) {
    if (adapter.id === "gearloop" && !process.env.GEARLOOP_API_KEY) {
      console.log(`SKIP  ${adapter.id}: GEARLOOP_API_KEY not set`);
      continue;
    }
    for (const query of QUERIES) {
      const started = Date.now();
      try {
        let count = 0;
        let sample: string | null = null;
        // One page is enough to tell whether the source answers.
        for await (const ads of adapter.search(query, 1)) {
          count += ads.length;
          sample ??= ads[0]
            ? `${ads[0].heading} (${ads[0].priceAmount ?? "?"} ${ads[0].priceCurrency ?? ""})`
            : null;
        }
        const ms = Date.now() - started;
        console.log(
          `OK    ${adapter.id} "${query}": ${count} ads in ${ms} ms${sample ? `, e.g. ${sample}` : ""}`,
        );
      } catch (err) {
        failed += 1;
        const message = err instanceof Error ? err.message : String(err);
        console.log(`FAIL  ${adapter.id} "${query}": ${message}`);
      }
    }
  }
  process.exit(failed > 0 ? 1 : 0);
}

main();
