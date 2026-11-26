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
    // The ads from the sources that did answer are saved; the exit code is
    // what turns the GitHub Actions run red so a dead source gets noticed.
    // Sources listed in SYNC_TOLERATE_FAILURES (comma-separated ids) are
    // known to refuse wherever this runs: they're reported as warnings and
    // don't fail the run.
    const tolerated = new Set(
      (process.env.SYNC_TOLERATE_FAILURES ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    const inCi = !!process.env.GITHUB_ACTIONS;
    let fatal = 0;
    for (const id of stats.failedSources) {
      const h = stats.sourceHealth[id];
      const why =
        h.lastError ??
        "returned no ads at all, so its response format has probably changed";
      const line = `${id} failed (${h.failures} of ${h.searches} searches, ${h.skipped} skipped): ${why}`;
      if (tolerated.has(id)) {
        console.warn(inCi ? `::warning::${line}` : `(tolerated) ${line}`);
      } else {
        fatal += 1;
        console.error(inCi ? `::error::${line}` : line);
      }
    }
    process.exit(fatal > 0 ? 1 : 0);
  })
  .catch((err) => {
    console.error("Sync failed:", err);
    process.exit(1);
  });
