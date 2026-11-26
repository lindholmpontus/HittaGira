import { z } from "zod";
import { cachedCatalog, fetchJson, withRetry } from "./fetching";
import { passesRelevance } from "./relevance";
import type { Adapter, NormalizedAd } from "./sources";

const BASE = "https://guitargeeks.se";
const PER_PAGE = 100;
const MAX_PAGES = 10;

const ProductImage = z.object({
  src: z.string().url(),
});

const ProductPrices = z.object({
  price: z.string(), // "8500000" — in minor units (öre)
  currency_code: z.string(),
  currency_minor_unit: z.number(),
});

const Product = z.object({
  id: z.number(),
  name: z.string(),
  slug: z.string(),
  permalink: z.string().url(),
  prices: ProductPrices,
  images: z.array(ProductImage),
  is_in_stock: z.boolean().nullish(),
});
type Product = z.infer<typeof Product>;

async function fetchPage(page: number): Promise<Product[]> {
  const params = new URLSearchParams({
    per_page: String(PER_PAGE),
    page: String(page),
  });
  const url = `${BASE}/wp-json/wc/store/v1/products?${params.toString()}`;
  return withRetry(async () =>
    z.array(Product.passthrough()).parse(await fetchJson(url)),
  );
}

// The shop holds a few dozen products, and its own search wants the exact
// phrase ("Fender Stratocaster" misses "Fender American Pro II
// Stratocaster"). So we read the whole catalogue once and filter it per
// model query, like the DLX and Halkans adapters.
const getAllProducts = cachedCatalog(async () => {
  const all: Product[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const products = await fetchPage(page);
    all.push(...products);
    if (products.length < PER_PAGE) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if (all.length === 0) throw new Error("GuitarGeeks: no products returned");
  return all;
});

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&#038;/g, "&")
    .replace(/&#8211;/g, "–")
    .replace(/&#8217;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ");
}

function normalize(p: Product): NormalizedAd | null {
  const heading = decodeEntities(p.name);
  // Convert minor units (öre) to SEK.
  const minor = Number(p.prices.price);
  if (!Number.isFinite(minor) || minor <= 0) return null;
  const priceAmount = Math.round(minor / Math.pow(10, p.prices.currency_minor_unit));
  const primary = p.images[0]?.src ?? null;
  return {
    sourceAdId: String(p.id),
    heading,
    priceAmount,
    priceCurrency: p.prices.currency_code,
    location: null,
    lat: null,
    lon: null,
    organisationName: "Guitar Geeks",
    isRetailer: true,
    tradeType: null,
    canonicalUrl: p.permalink,
    primaryImageUrl: primary,
    imageUrls: p.images.map((img) => img.src),
    publishedAt: null,
    isAuction: false,
    totalBids: null,
    auctionEndAt: null,
    buyNowPrice: null,
  };
}

export const guitargeeksAdapter: Adapter = {
  id: "guitargeeks",
  label: "GuitarGeeks",
  async *search(query: string) {
    const products = await getAllProducts();
    yield products
      .filter(
        (p) =>
          p.is_in_stock !== false &&
          passesRelevance(decodeEntities(p.name), query),
      )
      .map(normalize)
      .filter((n): n is NormalizedAd => n !== null);
  },
};
