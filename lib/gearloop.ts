import { z } from "zod";
import { cachedCatalog, fetchJson, withRetry } from "./fetching";
import { getPlace } from "./places";
import { passesRelevance } from "./relevance";
import type { Adapter, NormalizedAd } from "./sources";

// Gearloop (gearloop.se) — Swedish marketplace for music gear. Official
// read-only REST API, key issued by Gearloop (Bearer `gearloop_…`).
// Spec: https://api.gearloop.se/v1/openapi.json
// gearloop.se/api/v1 serves the same API, but Cloudflare's bot check there
// blocks GitHub Actions runners (403 "Just a moment...").
const BASE = "https://api.gearloop.se/v1";

// Gearloop's categories are flat: 4 = Elgitarrer, 1 = Akustiska gitarrer.
// Semi-acoustics and 12-strings are listed under one of these two.
const CATEGORIES = [4, 1];
const PER_PAGE = 100;
const MAX_PAGES = 30;

// The key allows 60 requests/minute, but the sync loop calls `search()` once
// per model (60+). So, like DLX and Halkans, we fetch both guitar categories
// once and filter the cached catalogue per model query.

// Gearloop asked for this on every link back to them.
const UTM_SOURCE = "hittagira";

const Image = z.object({ url: z.string() });

const Listing = z.object({
  id: z.number(),
  url: z.string(),
  title: z.string(),
  listing_type: z.string(),
  intent: z.string(),
  price: z
    .object({
      amount: z.number(),
      currency: z.string(),
      unit: z.string().nullish(),
    })
    .nullish(),
  location: z
    .object({
      community: z.object({ name: z.string().nullish() }),
      county: z.object({ name: z.string() }).nullish(),
    })
    .nullish(),
  published_at: z.string().nullish(),
  image: z.object({ thumb: Image.nullish() }).nullish(),
  account: z.object({
    name: z.string(),
    type: z.string(),
  }),
});
type Listing = z.infer<typeof Listing>;

const ListingsPage = z.object({
  data: z.array(Listing.passthrough()),
  pagination: z.object({ has_more: z.boolean() }),
});

async function fetchPage(
  apiKey: string,
  category: number,
  page: number,
): Promise<z.infer<typeof ListingsPage>> {
  const params = new URLSearchParams({
    category: String(category),
    intent: "sell",
    sort: "-published_at",
    per_page: String(PER_PAGE),
    page: String(page),
  });
  const url = `${BASE}/listings?${params.toString()}`;
  // Retries cover 429s (waiting out Retry-After) and the empty HTML page the
  // API host now and then answers GitHub's runners with.
  return withRetry(async () =>
    ListingsPage.parse(
      await fetchJson(url, { authorization: `Bearer ${apiKey}` }),
    ),
  );
}

// All or nothing: a half-read catalogue would make the sync mark every ad in
// the missing half as removed.
async function loadAllListings(apiKey: string): Promise<Listing[]> {
  const all: Listing[] = [];
  for (const category of CATEGORIES) {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const result = await fetchPage(apiKey, category, page);
      all.push(...result.data);
      if (!result.pagination.has_more) break;
      // Polite pause
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  if (all.length === 0) throw new Error("Gearloop: no listings returned");
  return all;
}

let getAllListings: (() => Promise<Listing[]>) | null = null;

function withUtm(url: string): string {
  const u = new URL(url);
  u.searchParams.set("utm_source", UTM_SOURCE);
  return u.toString();
}

function toNormalizedAd(l: Listing): NormalizedAd {
  const image = l.image?.thumb?.url ?? null;
  const community = l.location?.community.name ?? null;
  // Gearloop gives the municipality, not coordinates. When it's one of our
  // curated cities, use its centre so the "within X km" filter catches it.
  const place = getPlace(community);
  const isBusiness = l.account.type === "business";
  return {
    sourceAdId: String(l.id),
    heading: l.title.trim(),
    priceAmount: l.price?.amount ?? null,
    priceCurrency: l.price?.currency ?? "SEK",
    location: community ?? l.location?.county?.name ?? null,
    lat: place?.lat ?? null,
    lon: place?.lon ?? null,
    organisationName: isBusiness ? l.account.name : null,
    isRetailer: isBusiness,
    tradeType: null,
    canonicalUrl: withUtm(l.url),
    primaryImageUrl: image,
    imageUrls: image ? [image] : [],
    publishedAt: l.published_at ? new Date(l.published_at) : null,
    isAuction: false,
    totalBids: null,
    auctionEndAt: null,
    buyNowPrice: null,
  };
}

let warnedNoKey = false;

export const gearloopAdapter: Adapter = {
  id: "gearloop",
  label: "Gearloop",
  async *search(query: string) {
    const apiKey = process.env.GEARLOOP_API_KEY;
    if (!apiKey) {
      if (!warnedNoKey) {
        console.warn("[gearloop] GEARLOOP_API_KEY not set — skipping Gearloop");
        warnedNoKey = true;
      }
      return;
    }
    getAllListings ??= cachedCatalog(() => loadAllListings(apiKey));
    const listings = await getAllListings();
    const matches = listings
      .filter(
        (l) =>
          l.listing_type === "gear" &&
          // Rentals carry a per-hour/day price unit — only one-off sales here.
          !l.price?.unit &&
          passesRelevance(l.title, query),
      )
      .map(toNormalizedAd);
    yield matches;
  },
};
