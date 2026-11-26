import { z } from "zod";
import { fetchJson, withRetry } from "./fetching";
import { passesRelevance } from "./relevance";
import { isDirectlyIndexedShop, type Adapter, type NormalizedAd } from "./sources";

// The search endpoint behind blocket.se's own result pages. It's undocumented
// and can change without notice. Until November 2026 we went through the
// hosted wrapper at blocket-api.se, which was taken offline; this is the
// endpoint that wrapper called.
const SEARCH_URL =
  "https://www.blocket.se/recommerce/forsale/search/api/search/SEARCH_ID_BAP_COMMON";

// Blocket category "Underhållning och hobby" — covers musical instruments.
// Filtering here eliminates Aston Martin cars, La Martina clothing, Chris Martin furniture, etc.
const HOBBY_CATEGORY = "0.86";

const BlocketDoc = z.object({
  ad_id: z.number(),
  heading: z.string(),
  location: z.string().nullish(),
  canonical_url: z.string().url(),
  timestamp: z.number().nullish(),
  price: z
    .object({
      amount: z.number().nullish(),
      currency_code: z.string().nullish(),
    })
    .nullish(),
  coordinates: z
    .object({
      lat: z.number().nullish(),
      lon: z.number().nullish(),
    })
    .nullish(),
  organisation_name: z.string().nullish(),
  flags: z.array(z.string()).nullish(),
  trade_type: z.string().nullish(),
  image: z.object({ url: z.string().nullish() }).nullish(),
  image_urls: z.array(z.string()).nullish(),
});

const SearchResponse = z.object({
  docs: z.array(BlocketDoc.passthrough()),
  metadata: z
    .object({
      paging: z
        .object({
          current: z.number().nullish(),
          last: z.number().nullish(),
        })
        .nullish(),
      result_size: z
        .object({ match_count: z.number().nullish() })
        .nullish(),
    })
    .partial(),
});

async function fetchPage(query: string, page: number) {
  const params = new URLSearchParams({
    q: query,
    page: String(page),
    sort: "PUBLISHED_DESC",
    category: HOBBY_CATEGORY,
  });
  return withRetry(async () =>
    SearchResponse.parse(await fetchJson(`${SEARCH_URL}?${params.toString()}`)),
  );
}

function normalize(doc: z.infer<typeof BlocketDoc>): NormalizedAd {
  const images = doc.image_urls ?? (doc.image?.url ? [doc.image.url] : []);
  return {
    sourceAdId: String(doc.ad_id),
    heading: doc.heading,
    priceAmount: doc.price?.amount ?? null,
    priceCurrency: doc.price?.currency_code ?? null,
    location: doc.location ?? null,
    lat: doc.coordinates?.lat ?? null,
    lon: doc.coordinates?.lon ?? null,
    organisationName: doc.organisation_name ?? null,
    isRetailer: (doc.flags ?? []).includes("retailer"),
    tradeType: doc.trade_type ?? null,
    canonicalUrl: doc.canonical_url,
    primaryImageUrl: images[0] ?? null,
    imageUrls: images,
    publishedAt: doc.timestamp ? new Date(doc.timestamp) : null,
    isAuction: false,
    totalBids: null,
    auctionEndAt: null,
    buyNowPrice: null,
  };
}

export const blocketAdapter: Adapter = {
  id: "blocket",
  label: "Blocket",
  async *search(query: string, maxPages = 5) {
    let page = 1;
    while (page <= maxPages) {
      const result = await fetchPage(query, page);
      const relevant = result.docs.filter(
        (d) =>
          passesRelevance(d.heading, query) &&
          !isDirectlyIndexedShop(d.organisation_name),
      );
      yield relevant.map(normalize);
      const last = result.metadata.paging?.last ?? 1;
      if (page >= last) break;
      page += 1;
    }
  },
};
