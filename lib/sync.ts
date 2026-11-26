import { and, eq, sql } from "drizzle-orm";
import { db, schema } from "@/db/client";
import { blocketAdapter } from "@/lib/blocket";
import { traderaAdapter } from "@/lib/tradera";
import { musikborsenAdapter } from "@/lib/musikborsen";
import { guitargeeksAdapter } from "@/lib/guitargeeks";
import { halkansAdapter } from "@/lib/halkans";
import { gearloopAdapter } from "@/lib/gearloop";
import {
  SOURCES,
  SOURCE_IDS,
  type Adapter,
  type NormalizedAd,
  type SourceId,
} from "@/lib/sources";

const ADAPTERS: Adapter[] = [
  blocketAdapter,
  traderaAdapter,
  musikborsenAdapter,
  guitargeeksAdapter,
  halkansAdapter,
  gearloopAdapter,
];

// Ads not seen by any sync for this long are hidden, even if their source
// is down. Well above the sync interval so one bad run hides nothing.
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

// A source that fails this many searches in a row is left alone for the rest
// of the run, so an outage costs seconds instead of one timeout per model.
const GIVE_UP_AFTER = 5;

type SourceHealth = {
  /** Model searches tried against this source. */
  searches: number;
  failures: number;
  /** Model searches not tried because the source had already been given up on. */
  skipped: number;
  lastError: string | null;
};

export type SyncStats = {
  modelsProcessed: number;
  adsUpserted: number;
  adsNew: number;
  priceChanges: number;
  sourceBreakdown: Record<SourceId, { new: number; updated: number }>;
  sourceHealth: Record<SourceId, SourceHealth>;
  /** Sources this run could not read. Non-empty means the run needs a look. */
  failedSources: SourceId[];
};

function emptyStats(): SyncStats {
  const sourceBreakdown = {} as Record<
    SourceId,
    { new: number; updated: number }
  >;
  const sourceHealth = {} as Record<SourceId, SourceHealth>;
  for (const id of SOURCE_IDS) {
    sourceBreakdown[id] = { new: 0, updated: 0 };
    sourceHealth[id] = { searches: 0, failures: 0, skipped: 0, lastError: null };
  }
  return {
    modelsProcessed: 0,
    adsUpserted: 0,
    adsNew: 0,
    priceChanges: 0,
    sourceBreakdown,
    sourceHealth,
    failedSources: [],
  };
}

/**
 * A source counts as failed when the run gave up on it, when at least half its
 * searches failed, or when a marketplace returned no ads at all in a full run
 * (thousands of listings don't vanish; the response format changed). Shops
 * are exempt from the last rule: a small one can have none of our models, and
 * their adapters already fail on an empty catalogue.
 */
function findFailedSources(stats: SyncStats, fullRun: boolean): SourceId[] {
  return SOURCE_IDS.filter((id) => {
    const h = stats.sourceHealth[id];
    if (h.skipped > 0) return true;
    if (h.searches > 0 && h.failures * 2 >= h.searches) return true;
    const ads = stats.sourceBreakdown[id].new + stats.sourceBreakdown[id].updated;
    const configured = id !== "gearloop" || !!process.env.GEARLOOP_API_KEY;
    return (
      fullRun &&
      configured &&
      SOURCES[id].kind === "marketplace" &&
      h.searches > 0 &&
      ads === 0
    );
  });
}

async function syncModelForSource(
  modelId: number,
  query: string,
  adapter: Adapter,
  stats: SyncStats,
): Promise<void> {
  const seenSourceIds: string[] = [];

  for await (const ads of adapter.search(query)) {
    for (const ad of ads) {
      seenSourceIds.push(ad.sourceAdId);
      await upsertAd(modelId, adapter.id, ad, stats);
    }
  }

  // mark previously-seen ads for this (model, source) that weren't in this run as removed
  if (seenSourceIds.length > 0) {
    await db.run(sql`
      UPDATE ads
      SET removed_at = (unixepoch() * 1000)
      WHERE model_id = ${modelId}
        AND source = ${adapter.id}
        AND removed_at IS NULL
        AND source_ad_id NOT IN (${sql.join(
          seenSourceIds.map((id) => sql`${id}`),
          sql`, `,
        )})
    `);
  }
}

async function upsertAd(
  modelId: number,
  source: SourceId,
  ad: NormalizedAd,
  stats: SyncStats,
): Promise<void> {
  const existing = await db
    .select({
      id: schema.ads.id,
      priceAmount: schema.ads.priceAmount,
    })
    .from(schema.ads)
    .where(
      and(
        eq(schema.ads.source, source),
        eq(schema.ads.sourceAdId, ad.sourceAdId),
      ),
    )
    .get();

  const now = new Date();

  if (!existing) {
    const inserted = await db
      .insert(schema.ads)
      .values({
        source,
        sourceAdId: ad.sourceAdId,
        modelId,
        heading: ad.heading,
        priceAmount: ad.priceAmount,
        priceCurrency: ad.priceCurrency,
        location: ad.location,
        lat: ad.lat,
        lon: ad.lon,
        organisationName: ad.organisationName,
        isRetailer: ad.isRetailer,
        tradeType: ad.tradeType,
        canonicalUrl: ad.canonicalUrl,
        primaryImageUrl: ad.primaryImageUrl,
        imageUrlsJson:
          ad.imageUrls.length > 0 ? JSON.stringify(ad.imageUrls) : null,
        publishedAt: ad.publishedAt,
        isAuction: ad.isAuction,
        totalBids: ad.totalBids,
        auctionEndAt: ad.auctionEndAt,
        buyNowPrice: ad.buyNowPrice,
        firstSeenAt: now,
        lastSeenAt: now,
        removedAt: null,
      })
      .returning({ id: schema.ads.id })
      .get();
    stats.adsNew += 1;
    stats.adsUpserted += 1;
    stats.sourceBreakdown[source].new += 1;
    if (ad.priceAmount != null && inserted) {
      await db
        .insert(schema.priceHistory)
        .values({ adId: inserted.id, priceAmount: ad.priceAmount, observedAt: now })
        .run();
    }
  } else {
    await db
      .update(schema.ads)
      .set({
        modelId,
        heading: ad.heading,
        priceAmount: ad.priceAmount,
        priceCurrency: ad.priceCurrency,
        location: ad.location,
        organisationName: ad.organisationName,
        isRetailer: ad.isRetailer,
        primaryImageUrl: ad.primaryImageUrl,
        imageUrlsJson:
          ad.imageUrls.length > 0 ? JSON.stringify(ad.imageUrls) : null,
        // Keep the date an ad was first stored with (a renewed Blocket ad
        // shouldn't jump back to the top), but fill it in for ads stored
        // before their source gave us one.
        publishedAt: sql`COALESCE(${schema.ads.publishedAt}, ${ad.publishedAt?.getTime() ?? null})`,
        isAuction: ad.isAuction,
        totalBids: ad.totalBids,
        auctionEndAt: ad.auctionEndAt,
        buyNowPrice: ad.buyNowPrice,
        lastSeenAt: now,
        removedAt: null,
      })
      .where(eq(schema.ads.id, existing.id))
      .run();
    stats.adsUpserted += 1;
    stats.sourceBreakdown[source].updated += 1;
    if (ad.priceAmount != null && ad.priceAmount !== existing.priceAmount) {
      await db
        .insert(schema.priceHistory)
        .values({
          adId: existing.id,
          priceAmount: ad.priceAmount,
          observedAt: now,
        })
        .run();
      stats.priceChanges += 1;
    }
  }
}

export async function runSync(modelIds?: number[]): Promise<SyncStats> {
  const stats = emptyStats();

  const run = await db
    .insert(schema.syncRuns)
    .values({})
    .returning({ id: schema.syncRuns.id })
    .get();

  try {
    const allModels = await db
      .select({
        id: schema.models.id,
        searchQuery: schema.models.searchQuery,
      })
      .from(schema.models)
      .all();

    const targets = modelIds
      ? allModels.filter((m) => modelIds.includes(m.id))
      : allModels;

    const failuresInARow = new Map<SourceId, number>();

    for (const m of targets) {
      for (const adapter of ADAPTERS) {
        const health = stats.sourceHealth[adapter.id];
        if ((failuresInARow.get(adapter.id) ?? 0) >= GIVE_UP_AFTER) {
          health.skipped += 1;
          continue;
        }
        health.searches += 1;
        try {
          await syncModelForSource(m.id, m.searchQuery, adapter, stats);
          failuresInARow.set(adapter.id, 0);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const inARow = (failuresInARow.get(adapter.id) ?? 0) + 1;
          failuresInARow.set(adapter.id, inARow);
          health.failures += 1;
          // A source that is down fails every model the same way; log the
          // error once and count the repeats.
          if (message !== health.lastError) {
            console.error(
              `[sync] ${adapter.id} model ${m.id} (${m.searchQuery}) failed: ${message}`,
            );
          }
          health.lastError = message;
          if (inARow === GIVE_UP_AFTER) {
            console.error(
              `[sync] ${adapter.id} failed ${GIVE_UP_AFTER} searches in a row, skipping it for the rest of this run`,
            );
          }
        }
        // polite pause between source calls
        await new Promise((r) => setTimeout(r, 250));
      }
      stats.modelsProcessed += 1;
    }

    stats.failedSources = findFailedSources(stats, !modelIds);

    // A failed search throws before the per-model sweep in syncModelForSource,
    // so ads from a source that is down are never marked removed there.
    // Anything no source has confirmed recently is treated as gone; it comes
    // back if a later sync sees it.
    if (!modelIds) {
      const stale = await db.run(sql`
        UPDATE ads
        SET removed_at = (unixepoch() * 1000)
        WHERE removed_at IS NULL
          AND last_seen_at < (unixepoch() * 1000) - ${STALE_AFTER_MS}
      `);
      if (stale.rowsAffected > 0) {
        console.warn(`[sync] marked ${stale.rowsAffected} stale ads as removed`);
      }
    }

    await db
      .update(schema.syncRuns)
      .set({
        finishedAt: new Date(),
        modelsProcessed: stats.modelsProcessed,
        adsUpserted: stats.adsUpserted,
        adsNew: stats.adsNew,
        priceChanges: stats.priceChanges,
        error:
          stats.failedSources.length > 0
            ? `sources failed: ${stats.failedSources.join(", ")}`
            : null,
      })
      .where(eq(schema.syncRuns.id, run!.id))
      .run();

    return stats;
  } catch (err) {
    await db
      .update(schema.syncRuns)
      .set({
        finishedAt: new Date(),
        error: err instanceof Error ? err.message : String(err),
        modelsProcessed: stats.modelsProcessed,
        adsUpserted: stats.adsUpserted,
        adsNew: stats.adsNew,
        priceChanges: stats.priceChanges,
      })
      .where(eq(schema.syncRuns.id, run!.id))
      .run();
    throw err;
  }
}
