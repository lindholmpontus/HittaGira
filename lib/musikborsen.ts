import { cachedCatalog, fetchOk, withRetry } from "./fetching";
import { getPlace } from "./places";
import { passesRelevance } from "./relevance";
import type { Adapter, NormalizedAd } from "./sources";

// Musikbörsen moved from WordPress to Shopify in November 2026, which retired
// the WP REST endpoint this adapter used. Shopify's products.json feed answers
// scripts with 429 whatever the pace, so we read the public "Begagnat"
// collection pages instead: one product type at a time, 24 cards per page.
// robots.txt allows collection pages with a single filter.
const BASE = "https://www.musikborsen.se";
const COLLECTION_PATH = "/collections/begagnat";
const PRODUCT_TYPES = ["Elgitarr", "Stålsträngad gitarr"];
const PER_PAGE = 24;
const MAX_PAGES = 40;
const PAUSE_MS = 500;

type Product = {
  handle: string;
  title: string;
  priceAmount: number;
  imageUrl: string | null;
  /** The shop holding the guitar, e.g. "Västerås". */
  city: string | null;
  /** When the product photo was uploaded: the closest thing to a listing date. */
  photoAt: Date | null;
};

function decodeEntities(s: string): string {
  return s
    .replace(/&#x?([0-9a-fA-F]+);/g, (whole, code: string) =>
      String.fromCodePoint(parseInt(code, /x/i.test(whole) ? 16 : 10)),
    )
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function text(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/** Parses one `<article class="card">` block; null when it isn't for sale. */
function parseCard(card: string): Product | null {
  const handle = card.match(/href="\/products\/([^"?#]+)"/)?.[1];
  const title = card.match(/class="card__title"[^>]*>([\s\S]*?)<\/h3>/)?.[1];
  if (!handle || !title) return null;
  if (/class="stock stock--out"/.test(card)) return null;

  // "1 199 kr". A reduced price is shown as price__now next to the old one.
  const priceText = card.match(/class="price__now"[^>]*>([^<]+)</)?.[1];
  const priceAmount = priceText ? Number(priceText.replace(/[^\d]/g, "")) : NaN;
  if (!Number.isFinite(priceAmount) || priceAmount < 1) return null;

  const src = card.match(/<img[^>]+src="([^"]+)"/)?.[1];
  const imageUrl = src
    ? decodeEntities(src).replace(/^\/\//, "https://")
    : null;

  // The cards carry no date, but Shopify stamps each image URL with its
  // upload time ("?v=1795707667", Unix seconds), and photos go up when the
  // guitar is listed. Without it every ad would sort by when we first saw it,
  // and a first import would fill the front page's "newest" list.
  const stamp = Number(imageUrl?.match(/[?&]v=(\d{9,10})(?:&|$)/)?.[1]) * 1000;
  const photoAt =
    stamp > Date.UTC(2015, 0, 1) && stamp <= Date.now() ? new Date(stamp) : null;

  // "Mxr · Västerås · Finns i butik": brand, shop, stock.
  const meta = card.match(/class="card__meta[^"]*"[^>]*>([\s\S]*?)<\/p>/)?.[1];
  const city = meta ? (text(meta).split("·")[1]?.trim() ?? null) : null;

  return {
    handle,
    title: text(title),
    priceAmount,
    imageUrl,
    city: city || null,
    photoAt,
  };
}

async function fetchPage(
  productType: string,
  page: number,
): Promise<{ products: Product[]; cards: number }> {
  const params = new URLSearchParams({ "filter.p.product_type": productType });
  if (page > 1) params.set("page", String(page));
  const url = `${BASE}${COLLECTION_PATH}?${params.toString()}`;
  const res = await withRetry(() => fetchOk(url, { accept: "text/html" }));
  const html = await res.text();
  const cards = html.split(/<article class="card"/).slice(1);
  const products: Product[] = [];
  for (const card of cards) {
    const parsed = parseCard(card);
    if (parsed) products.push(parsed);
  }
  return { products, cards: cards.length };
}

// All or nothing: a half-read catalogue would make the sync mark every ad in
// the missing half as removed.
const getAllProducts = cachedCatalog(async () => {
  const byHandle = new Map<string, Product>();
  for (const productType of PRODUCT_TYPES) {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { products, cards } = await fetchPage(productType, page);
      // No cards on the first page means the markup changed.
      if (page === 1 && cards === 0) {
        throw new Error(`Musikbörsen: no products found for "${productType}"`);
      }
      for (const p of products) byHandle.set(p.handle, p);
      if (cards < PER_PAGE) break;
      await new Promise((r) => setTimeout(r, PAUSE_MS));
    }
  }
  return [...byHandle.values()];
});

function toNormalizedAd(p: Product): NormalizedAd {
  // Each guitar sits in one of Musikbörsen's shops. When that city is one of
  // our curated places, use its centre so the "within X km" filter catches it.
  const place = getPlace(p.city);
  return {
    sourceAdId: p.handle,
    heading: p.title,
    priceAmount: p.priceAmount,
    priceCurrency: "SEK",
    location: p.city,
    lat: place?.lat ?? null,
    lon: place?.lon ?? null,
    organisationName: "Musikbörsen",
    isRetailer: true,
    tradeType: null,
    canonicalUrl: `${BASE}/products/${p.handle}`,
    primaryImageUrl: p.imageUrl,
    imageUrls: p.imageUrl ? [p.imageUrl] : [],
    publishedAt: p.photoAt,
    isAuction: false,
    totalBids: null,
    auctionEndAt: null,
    buyNowPrice: null,
  };
}

export const musikborsenAdapter: Adapter = {
  id: "musikborsen",
  label: "MusikBörsen",
  async *search(query: string) {
    const products = await getAllProducts();
    yield products
      .filter((p) => passesRelevance(p.title, query))
      .map(toNormalizedAd);
  },
};
