import { cachedCatalog, fetchOk, withRetry } from "./fetching";
import { passesRelevance } from "./relevance";
import type { Adapter, NormalizedAd } from "./sources";

const BASE = "https://www.dlxmusic.se";
const CATEGORY_PATH = "/dlx/used-b-stock/gitarr-bas-begagnat-b-stock-demo";
const MAX_PAGES = 8;

type ParsedProduct = {
  articleNumber: string;
  name: string;
  description: string;
  url: string;
  priceAmount: number | null;
  primaryImageUrl: string | null;
};

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x?([0-9a-fA-F]+);/g, (m, code) =>
      String.fromCharCode(parseInt(code, m.toLowerCase().includes("x") ? 16 : 10)),
    )
    .replace(/&nbsp;/g, " ");
}

/** Pull the first capturing group, or null. */
function pick(re: RegExp, block: string): string | null {
  const m = block.match(re);
  return m ? m[1] : null;
}

/** Parse a single <li class="product-list__item"> block. */
function parseBlock(block: string): ParsedProduct | null {
  const articleNumber =
    pick(/data-article-number="(\d+)"/, block) ??
    pick(/data-item-id="(\d+)"/, block);
  if (!articleNumber) return null;

  const href =
    pick(/<a[^>]+href="([^"]+)"[^>]*itemprop="url"/, block) ??
    pick(/data-href="([^"]+)"/, block);
  if (!href) return null;

  const name = pick(
    /<h3[^>]*class="[^"]*product__name[^"]*"[^>]*>([^<]+)<\/h3>/,
    block,
  );
  if (!name) return null;

  const desc = pick(
    /<p[^>]*class="[^"]*product__description[^"]*"[^>]*>([^<]+)<\/p>/,
    block,
  );

  // <div itemprop="price" content="19999.00" class=price>
  const priceRaw = pick(/itemprop="price"\s+content="([0-9.]+)"/, block);
  const priceAmount = priceRaw ? Math.round(Number(priceRaw)) : null;
  if (priceAmount == null || !Number.isFinite(priceAmount) || priceAmount < 1) {
    return null;
  }

  // First product image (skip the bstock-tag .png in the product__tag div).
  const imgs = Array.from(
    block.matchAll(/src="(\/storage\/[^"]+?\.(?:jpe?g|png|webp))"/gi),
  ).map((m) => m[1]);
  const productImg = imgs.find((u) => !/bstock|sv_dlx_music/i.test(u));
  const primaryImageUrl = productImg ? `${BASE}${productImg}` : null;

  return {
    articleNumber,
    name: decodeEntities(name).trim(),
    description: desc ? decodeEntities(desc).trim() : "",
    url: href.startsWith("http") ? href : `${BASE}${href}`,
    priceAmount,
    primaryImageUrl,
  };
}

async function fetchPage(page: number): Promise<ParsedProduct[]> {
  const url = `${BASE}${CATEGORY_PATH}?page=${page}`;
  const res = await withRetry(() => fetchOk(url, { accept: "text/html" }));
  const html = await res.text();
  // Split by product-list__item li tags
  const blocks = html.split(/<li[^>]*class="[^"]*product-list__item/);
  // first element is preamble, skip it
  const items: ParsedProduct[] = [];
  for (let i = 1; i < blocks.length; i++) {
    const parsed = parseBlock(blocks[i]);
    if (parsed) items.push(parsed);
  }
  return items;
}

// All or nothing: a half-read catalogue would make the sync mark every ad in
// the missing half as removed. The sync loop calls `search()` once per model,
// so the catalogue is loaded once and cached.
const getAllProducts = cachedCatalog(async () => {
  const all: ParsedProduct[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const items = await fetchPage(page);
    if (items.length === 0) break;
    all.push(...items);
    // Polite pause
    await new Promise((r) => setTimeout(r, 250));
  }
  // An empty first page means the markup changed, not that the shop is empty.
  if (all.length === 0) throw new Error("DLX: no products found on page 1");
  return all;
});

function toNormalizedAd(p: ParsedProduct): NormalizedAd {
  return {
    sourceAdId: p.articleNumber,
    heading: p.name,
    priceAmount: p.priceAmount,
    priceCurrency: "SEK",
    location: null,
    lat: null,
    lon: null,
    organisationName: "DLX Music",
    isRetailer: true,
    tradeType: null,
    canonicalUrl: p.url,
    primaryImageUrl: p.primaryImageUrl,
    imageUrls: p.primaryImageUrl ? [p.primaryImageUrl] : [],
    publishedAt: null,
    isAuction: false,
    totalBids: null,
    auctionEndAt: null,
    buyNowPrice: null,
  };
}

export const dlxmusicAdapter: Adapter = {
  id: "dlxmusic",
  label: "DLX Music",
  async *search(query: string) {
    const products = await getAllProducts();
    const matches = products
      .filter((p) => passesRelevance(p.name, query))
      .map(toNormalizedAd);
    yield matches;
  },
};
