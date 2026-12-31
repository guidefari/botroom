import type { SearchProvider } from './search-registry.ts';
import type { CheckedQuery, ProviderResult } from './web-search-query.ts';

type TavilyError = {
  readonly status: 'no_key' | 'provider_error';
  readonly reason?: string;
  readonly retryable?: boolean;
  readonly tried?: string[];
  readonly message: string;
};

type TavilyCallOutcome =
  | { readonly error: TavilyError; readonly results?: undefined }
  | { readonly results: ProviderResult[]; readonly error?: undefined };

type TavilySearchRequest = {
  readonly spec: Pick<SearchProvider, 'id' | 'label'>;
  readonly key: string;
  readonly checked: CheckedQuery;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly send: (init: RequestInit) => Promise<Response>;
};

export async function executeTavilySearch({
  spec,
  key,
  checked,
  timeoutMs,
  signal,
  send,
}: TavilySearchRequest): Promise<TavilyCallOutcome> {
  const body = {
    query: checked.query,
    search_depth: 'basic',
    max_results: checked.maxResults,
    include_answer: false,
    include_raw_content: false,
    include_images: false,
    include_published_date: true,
    ...(checked.freshness ? { time_range: checked.freshness } : {}),
    ...(checked.site ? { include_domains: [checked.site] } : {}),
  };
  const providerError = (message: string, retryable = true): TavilyCallOutcome => ({
    error: { status: 'provider_error', retryable, tried: [spec.id], message },
  });
  const timeout = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await send({
      method: 'POST',
      redirect: 'manual',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
  } catch (error) {
    signal?.throwIfAborted();
    return providerError(
      error instanceof Error && error.name === 'TimeoutError'
        ? `${spec.label} didn’t answer within ${Math.round(timeoutMs / 1000)} s.`
        : `Couldn’t reach ${spec.label}.`,
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403)
      return {
        error: {
          status: 'no_key',
          reason: 'rejected',
          message: `${spec.label} didn’t accept the saved key. The person can replace it in Settings → Tools → Web search.`,
        },
      };
    if (response.status === 432 || response.status === 433)
      return providerError(
        `The ${spec.label} account’s search allowance is used up for now.`,
        false,
      );
    if (response.status === 429)
      return providerError(`${spec.label} is rate limiting searches. Try again shortly.`);
    return providerError(`${spec.label} answered with an error (${response.status}).`);
  }
  try {
    const json: { results?: unknown } | null | undefined = await response.json();
    return { results: Array.isArray(json?.results) ? json.results : [] };
  } catch {
    signal?.throwIfAborted();
    return providerError(`${spec.label} sent an answer Botroom couldn’t read.`);
  }
}
