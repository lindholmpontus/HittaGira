// Shared fetch plumbing for the source adapters: a timeout on every request,
// errors for non-2xx answers, a couple of retries, and a per-process cache
// for the sources that are read as one whole catalogue.

const TIMEOUT_MS = 20_000;
const MAX_RETRY_WAIT_MS = 60_000;

export const USER_AGENT = "HittaGira/0.1 (+https://hittagira.se)";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    /** Seconds from a Retry-After header, when the server sent one. */
    readonly retryAfter: number | null,
    body: string,
  ) {
    super(`HTTP ${status} for ${url}${body ? `: ${body.slice(0, 200)}` : ""}`);
    this.name = "HttpError";
  }
}

/** `fetch` that times out and throws an HttpError on a non-2xx response. */
export async function fetchOk(
  url: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  const res = await fetch(url, {
    headers: { "user-agent": USER_AGENT, ...headers },
    cache: "no-store",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const retryAfter = Number(res.headers.get("retry-after"));
    const body = await res.text().catch(() => "");
    throw new HttpError(
      res.status,
      url,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
      body,
    );
  }
  return res;
}

/** JSON body of a 2xx response; a readable error when it's something else. */
export async function fetchJson(
  url: string,
  headers: Record<string, string> = {},
): Promise<unknown> {
  const res = await fetchOk(url, { accept: "application/json", ...headers });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `Expected JSON from ${url}, got ${res.headers.get("content-type")}: ${text.slice(0, 120)}`,
    );
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs `fn` up to `attempts` times. Covers the whole fetch-and-parse step, so
 * a 200 answer with the wrong body is retried too. A 4xx other than 429 is the
 * server's final word and isn't retried.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  attempts = 3,
  delayMs = 2_000,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const status = err instanceof HttpError ? err.status : null;
      const final = status != null && status < 500 && status !== 429;
      if (final || attempt >= attempts) throw err;
      const retryAfter = err instanceof HttpError ? err.retryAfter : null;
      await sleep(
        Math.min(
          retryAfter != null ? retryAfter * 1000 : delayMs * attempt,
          MAX_RETRY_WAIT_MS,
        ),
      );
    }
  }
}

/**
 * Caches one catalogue load per process. The sync loop calls `search()` once
 * per model, so sources read as a whole catalogue load it once and filter it.
 * A failed load is remembered as well, so a source that is down costs one
 * round of requests and not one per model.
 */
export function cachedCatalog<T>(
  load: () => Promise<T[]>,
  ttlMs = 30 * 60 * 1000,
): () => Promise<T[]> {
  let cache: { at: number; result: Promise<T[]> } | null = null;
  return () => {
    const now = Date.now();
    if (!cache || now - cache.at >= ttlMs) {
      const result = load();
      // The rejection is handled by whoever awaits it.
      result.catch(() => {});
      cache = { at: now, result };
    }
    return cache.result;
  };
}
