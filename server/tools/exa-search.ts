import { Lru } from './web-search-cache.ts';
import type { CheckedQuery, ProviderResult } from './web-search-query.ts';

export type ExaFetch = typeof globalThis.fetch;

export const EXA_SEARCH = 'exa';
export const EXA_API_BASE = 'https://api.exa.ai';

export const EXA_SEARCH_LIMITS = Object.freeze({
  timeoutMs: 12_000,
  responseBytes: 4 * 1024 * 1024,
  cacheMs: 10 * 60_000,
  cacheEntries: 200,
  highlightChars: 400,
});

export type ExaSearchOptions = {
  apiKey: string;
  base?: string;
  fetch?: ExaFetch;
  now?: () => number;
  timeoutMs?: number;
  maxBytes?: number;
};

export type ExaRawResultItem = {
  readonly url?: unknown;
  readonly title?: unknown;
  readonly publishedDate?: unknown;
  readonly highlights?: unknown;
  readonly summary?: unknown;
  readonly text?: unknown;
};

export type ExaHttpOperation = 'request' | 'read_body';

export type ExaHttpFailure =
  | { readonly kind: 'aborted' }
  | {
      readonly kind: 'rejected';
      readonly reason: 'empty_key' | 'unauthorized' | 'forbidden';
      readonly status?: number;
    }
  | { readonly kind: 'rate_limit'; readonly status: 429; readonly retryAfterMs?: number }
  | { readonly kind: 'timeout'; readonly operation: ExaHttpOperation; readonly timeoutMs: number }
  | { readonly kind: 'transport'; readonly operation: ExaHttpOperation }
  | { readonly kind: 'http'; readonly status: number; readonly retryable: boolean }
  | {
      readonly kind: 'decode';
      readonly reason: 'empty_body' | 'response_too_large' | 'invalid_json';
      readonly maxBytes?: number;
      readonly receivedBytes?: number;
    };

export type ExaHttpOutcome =
  | { readonly ok: true; readonly payload: unknown }
  | { readonly ok: false; readonly failure: ExaHttpFailure };

export type ExaHttpRequest = {
  readonly apiKey: string;
  readonly query: CheckedQuery;
  readonly signal?: AbortSignal;
  readonly base?: string;
  readonly fetch?: ExaFetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
};

type ExaTransportOptions = Omit<ExaHttpRequest, 'apiKey' | 'query' | 'signal'>;

const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
const FRESHNESS_DAYS: Readonly<Record<string, number>> = {
  day: 1,
  week: 7,
  month: 30,
  year: 365,
};

const fail = (failure: ExaHttpFailure): ExaHttpOutcome => ({ ok: false, failure });

function startDateForFreshness(freshness: string | null, nowMs: number): string | null {
  if (!freshness) return null;
  const days = FRESHNESS_DAYS[freshness];
  if (!days) return null;
  return new Date(nowMs - days * 24 * 60 * 60 * 1000).toISOString();
}

function resolvePositiveLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const whole = Math.floor(value);
  return whole < 1 ? fallback : Math.min(whole, max);
}

function parseRetryAfterMs(header: string | null, nowMs: number): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds)
      ? Math.min(Math.max(0, seconds * 1000), MAX_RETRY_AFTER_MS)
      : undefined;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed)
    ? undefined
    : Math.min(Math.max(0, parsed - nowMs), MAX_RETRY_AFTER_MS);
}

function parseContentLength(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : undefined;
}

function isTimeoutCause(cause: unknown): boolean {
  if (cause instanceof Error) return cause.name === 'TimeoutError';
  return (
    typeof cause === 'object' && cause !== null && 'name' in cause && cause.name === 'TimeoutError'
  );
}

function classifyCaught(
  cause: unknown,
  operation: ExaHttpOperation,
  signal: AbortSignal | undefined,
  timedOut: boolean,
  timeoutMs: number,
): ExaHttpOutcome {
  if (signal?.aborted) return fail({ kind: 'aborted' });
  if (timedOut || isTimeoutCause(cause)) return fail({ kind: 'timeout', operation, timeoutMs });
  return fail({ kind: 'transport', operation });
}

function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onLateResolve?: (value: T) => void,
): Promise<T> {
  if (signal.aborted) {
    void promise.then(
      (value) => onLateResolve?.(value),
      () => {},
    );
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) {
          onLateResolve?.(value);
          return;
        }
        settled = true;
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        reject(error);
      },
    );
  });
}

function snippetOf(item: ExaRawResultItem): string {
  if (Array.isArray(item.highlights)) {
    const joined = item.highlights
      .filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
      .map((h) => h.replace(/\s+/g, ' ').trim())
      .join(' ... ');
    if (joined) return joined;
  }
  if (typeof item.summary === 'string' && item.summary.trim()) {
    return item.summary.replace(/\s+/g, ' ').trim();
  }
  if (typeof item.text === 'string' && item.text.trim()) {
    return item.text.replace(/\s+/g, ' ').trim();
  }
  return '';
}

function buildExaSearchBody(checked: CheckedQuery, nowMs: number) {
  const startPublishedDate = startDateForFreshness(checked.freshness, nowMs);
  return {
    query: checked.query,
    numResults: checked.maxResults,
    contents: {
      highlights: { maxCharacters: EXA_SEARCH_LIMITS.highlightChars },
    },
    ...(checked.site ? { includeDomains: [checked.site] } : {}),
    ...(startPublishedDate ? { startPublishedDate } : {}),
  };
}

export function mapExaSearchItem(item: ExaRawResultItem): ProviderResult {
  return {
    url: item.url,
    title: item.title,
    published_date: item.publishedDate,
    content: snippetOf(item),
  };
}

function extractLegacyResults(payload: unknown): ProviderResult[] {
  if (typeof payload !== 'object' || payload === null || !('results' in payload)) return [];
  if (!Array.isArray(payload.results)) return [];
  const mapped: ProviderResult[] = [];
  for (const entry of payload.results) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    mapped.push(
      mapExaSearchItem({
        url: 'url' in entry ? entry.url : undefined,
        title: 'title' in entry ? entry.title : undefined,
        publishedDate: 'publishedDate' in entry ? entry.publishedDate : undefined,
        highlights: 'highlights' in entry ? entry.highlights : undefined,
        summary: 'summary' in entry ? entry.summary : undefined,
        text: 'text' in entry ? entry.text : undefined,
      }),
    );
  }
  return mapped;
}

async function readBoundedJson(
  response: Response,
  requestSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
  hasTimedOut: () => boolean,
  timeoutMs: number,
  maxBytes: number,
): Promise<ExaHttpOutcome> {
  if (!response.body) return fail({ kind: 'decode', reason: 'empty_body' });
  const declaredBytes = parseContentLength(response.headers.get('content-length'));
  if (declaredBytes !== undefined && declaredBytes > maxBytes) {
    await response.body.cancel().catch(() => {});
    return fail({
      kind: 'decode',
      reason: 'response_too_large',
      maxBytes,
      receivedBytes: declaredBytes,
    });
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    if (requestSignal.aborted) {
      await reader.cancel().catch(() => {});
      return callerSignal?.aborted
        ? fail({ kind: 'aborted' })
        : fail({ kind: 'timeout', operation: 'read_body', timeoutMs });
    }
    for (;;) {
      const step = await raceWithSignal(reader.read(), requestSignal);
      if (step.done) break;
      total += step.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return fail({
          kind: 'decode',
          reason: 'response_too_large',
          maxBytes,
          receivedBytes: total,
        });
      }
      chunks.push(step.value);
    }
  } catch (cause: unknown) {
    if (requestSignal.aborted) await reader.cancel().catch(() => {});
    return classifyCaught(cause, 'read_body', callerSignal, hasTimedOut(), timeoutMs);
  } finally {
    reader.releaseLock();
  }

  if (callerSignal?.aborted) return fail({ kind: 'aborted' });
  if (hasTimedOut()) return fail({ kind: 'timeout', operation: 'read_body', timeoutMs });
  if (total === 0) return fail({ kind: 'decode', reason: 'empty_body' });

  try {
    const payload: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return { ok: true, payload };
  } catch {
    return fail({ kind: 'decode', reason: 'invalid_json' });
  }
}

class ExaTransport {
  readonly #base: string;
  readonly #fetch: ExaFetch;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  readonly #maxBytes: number;

  constructor({
    base = EXA_API_BASE,
    fetch = (...args) => globalThis.fetch(...args),
    now = Date.now,
    timeoutMs = EXA_SEARCH_LIMITS.timeoutMs,
    maxBytes = EXA_SEARCH_LIMITS.responseBytes,
  }: ExaTransportOptions = {}) {
    this.#base = base.replace(/\/+$/, '');
    this.#fetch = fetch;
    this.#now = now;
    this.#timeoutMs = resolvePositiveLimit(
      timeoutMs,
      EXA_SEARCH_LIMITS.timeoutMs,
      EXA_SEARCH_LIMITS.timeoutMs,
    );
    this.#maxBytes = resolvePositiveLimit(
      maxBytes,
      EXA_SEARCH_LIMITS.responseBytes,
      EXA_SEARCH_LIMITS.responseBytes,
    );
  }

  async postSearch(
    apiKey: string,
    checked: CheckedQuery,
    signal?: AbortSignal,
  ): Promise<ExaHttpOutcome> {
    if (signal?.aborted) return fail({ kind: 'aborted' });
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) return fail({ kind: 'rejected', reason: 'empty_key' });

    const body = buildExaSearchBody(checked, this.#now());
    const timeoutController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort(new DOMException('Exa request timed out.', 'TimeoutError'));
    }, this.#timeoutMs);
    timer.unref?.();
    const requestSignal = signal
      ? AbortSignal.any([timeoutController.signal, signal])
      : timeoutController.signal;

    try {
      let response: Response;
      try {
        response = await raceWithSignal(
          (async () => {
            let response: Response;
            response = await this.#fetch(`${this.#base}/search`, {
              method: 'POST',
              redirect: 'manual',
              headers: {
                'x-api-key': trimmedKey,
                'content-type': 'application/json',
                'user-agent': 'botroom/1.0',
              },
              body: JSON.stringify(body),
              signal: requestSignal,
            });
            return response;
          })(),
          requestSignal,
          (late) => {
            void late.body?.cancel().catch(() => {});
          },
        );
      } catch (cause: unknown) {
        return classifyCaught(cause, 'request', signal, timedOut, this.#timeoutMs);
      }

      if (signal?.aborted) {
        await response.body?.cancel().catch(() => {});
        return fail({ kind: 'aborted' });
      }
      if (timedOut) {
        await response.body?.cancel().catch(() => {});
        return fail({ kind: 'timeout', operation: 'request', timeoutMs: this.#timeoutMs });
      }
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => {});
        return fail({
          kind: 'rejected',
          reason: response.status === 401 ? 'unauthorized' : 'forbidden',
          status: response.status,
        });
      }
      if (response.status === 429) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), this.#now());
        await response.body?.cancel().catch(() => {});
        return fail({
          kind: 'rate_limit',
          status: 429,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        });
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return fail({
          kind: 'http',
          status: response.status,
          retryable: response.status === 408 || response.status >= 500,
        });
      }

      return await readBoundedJson(
        response,
        requestSignal,
        signal,
        () => timedOut,
        this.#timeoutMs,
        this.#maxBytes,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

export function executeExaSearch(request: ExaHttpRequest): Promise<ExaHttpOutcome> {
  const transport = new ExaTransport({
    base: request.base,
    fetch: request.fetch,
    now: request.now,
    timeoutMs: request.timeoutMs,
    maxBytes: request.maxBytes,
  });
  return transport.postSearch(request.apiKey, request.query, request.signal);
}

export class ExaSearch {
  readonly #apiKey: string;
  readonly #transport: ExaTransport;
  readonly #cache: Lru<ProviderResult[]>;

  constructor({ apiKey, base, fetch, now = Date.now, timeoutMs, maxBytes }: ExaSearchOptions) {
    this.#apiKey = apiKey;
    this.#transport = new ExaTransport({ base, fetch, now, timeoutMs, maxBytes });
    this.#cache = new Lru(EXA_SEARCH_LIMITS.cacheEntries, EXA_SEARCH_LIMITS.cacheMs, now);
  }

  async search(
    checked: CheckedQuery,
    signal?: AbortSignal,
    beforeDispatch?: () => boolean,
  ): Promise<ProviderResult[] | null> {
    signal?.throwIfAborted();
    const cacheKey = JSON.stringify([
      checked.query.toLowerCase(),
      checked.freshness,
      checked.site,
      checked.maxResults,
    ]);
    const cached = this.#cache.get(cacheKey);
    if (cached) return cached;

    if (beforeDispatch && !beforeDispatch()) return null;
    const outcome = await this.#transport.postSearch(this.#apiKey, checked, signal);
    if (!outcome.ok) {
      if (outcome.failure.kind === 'aborted') signal?.throwIfAborted();
      return null;
    }

    const mapped = extractLegacyResults(outcome.payload);
    this.#cache.set(cacheKey, mapped);
    return mapped;
  }
}

export function exaSearchFromEnv(
  apiKey: string | undefined = process.env.BOTROOM_EXA_API_KEY,
  options: Omit<ExaSearchOptions, 'apiKey'> = {},
): ExaSearch | null {
  const trimmed = apiKey?.trim();
  if (!trimmed) return null;
  return new ExaSearch({ apiKey: trimmed, ...options });
}
