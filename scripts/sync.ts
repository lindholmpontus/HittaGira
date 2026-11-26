import "./_env";
import { runSync } from "../lib/sync";

const ids = process.argv
  .slice(2)
  .map((s) => Number(s))
  .filter((n) => !Number.isNaN(n));
const target = ids.length > 0 ? ids : undefined;

const start = Date.now();
runSync(target)
  .then((stats) => {
    const dur = ((Date.now() - start) / 1000).toFixed(1);
    console.log(`Sync finished in ${dur}s:`, stats);
    if (stats.failedSources.length === 0) process.exit(0);
    // The ads from the sources that did answer are saved; the exit code is
    // what turns the GitHub Actions run red so a dead source gets noticed.
    for (const id of stats.failedSources) {
      const h = stats.sourceHealth[id];
      const why =
        h.lastError ??
        "returned no ads at all, so its response format has probably changed";
      const line = `${id} failed (${h.failures} of ${h.searches} searches, ${h.skipped} skipped): ${why}`;
      console.error(process.env.GITHUB_ACTIONS ? `::error::${line}` : line);
    }
    process.exit(1);
  })
  .catch((err) => {
    console.error("Sync failed:", err);
    process.exit(1);
  });
