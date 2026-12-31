import { Context, Effect, Layer, Match, Schema } from 'effect';
import { dedupeUrlKey, interleaveProviderBatches, normaliseUrl } from './web-search-query.ts';
import type {
  CheckedQuery,
  ProviderResult,
  SearchResult,
  SearchScope,
} from './web-search-query.ts';

export const PublicSearchProvider = Schema.Literals(['tavily', 'exa']);
export type PublicSearchProvider = Schema.Schema.Type<typeof PublicSearchProvider>;

export const SearchRoutingStrategy = Schema.Literals(['priority', 'blend']);
export type SearchRoutingStrategy = Schema.Schema.Type<typeof SearchRoutingStrategy>;

export const SearchRoutingPreference = Schema.Struct({
  strategy: SearchRoutingStrategy,
  order: Schema.UniqueArray(PublicSearchProvider).pipe(Schema.check(Schema.isMinLength(1))),
});
export interface SearchRoutingPreference extends Schema.Schema.Type<
  typeof SearchRoutingPreference
> {}

export const DEFAULT_SEARCH_ROUTING_PREFERENCE: SearchRoutingPreference = {
  strategy: 'priority',
  order: ['tavily', 'exa'],
};

const TrimmedAccount = Schema.NonEmptyString.pipe(Schema.check(Schema.isTrimmed()));

export const ProviderFailureRecord = Schema.Struct({
  provider: PublicSearchProvider,
  status: Schema.Literals(['no_key', 'provider_error']),
  reason: Schema.optionalKey(Schema.String),
  retryable: Schema.optionalKey(Schema.Boolean),
  message: Schema.String,
});
export interface ProviderFailureRecord extends Schema.Schema.Type<typeof ProviderFailureRecord> {}

export class SearchDeniedError extends Schema.TaggedError<
  SearchDeniedError,
  { readonly brand: unique symbol }
>()('SearchDeniedError', {
  reason: Schema.Literals(['policy', 'budget', 'overall']),
  message: Schema.String,
  provider: Schema.optionalKey(PublicSearchProvider),
}) {}

export class SearchProvidersFailedError extends Schema.TaggedError<
  SearchProvidersFailedError,
  { readonly brand: unique symbol }
>()('SearchProvidersFailedError', {
  strategy: SearchRoutingStrategy,
  tried: Schema.Array(PublicSearchProvider),
  failures: Schema.Array(ProviderFailureRecord),
  message: Schema.String,
}) {}

export type SearchRoutingError =
  | Schema.SchemaError
  | SearchDeniedError
  | SearchProvidersFailedError;

export interface ProviderSearchInput {
  readonly account: string;
  readonly query: CheckedQuery;
  readonly scope: SearchScope;
}

export type ProviderSearchOutcome =
  | {
      readonly status: 'ok';
      readonly results: ReadonlyArray<ProviderResult>;
      readonly cached: boolean;
    }
  | Omit<ProviderFailureRecord, 'provider'>;

export interface SearchPreflightInput extends ProviderSearchInput {
  readonly preference: SearchRoutingPreference;
}

export interface SearchProvidersConfig {
  readonly providers: Readonly<
    Record<
      PublicSearchProvider,
      (input: ProviderSearchInput) => Effect.Effect<ProviderSearchOutcome, SearchDeniedError>
    >
  >;
  readonly authorize?: (input: SearchPreflightInput) => Effect.Effect<void, SearchDeniedError>;
}

export interface SearchProvidersInterface {
  readonly search: (
    provider: PublicSearchProvider,
    input: ProviderSearchInput,
  ) => Effect.Effect<ProviderSearchOutcome, SearchDeniedError>;
  readonly authorize: (input: SearchPreflightInput) => Effect.Effect<void, SearchDeniedError>;
}

export class SearchProviders extends Context.Service<SearchProviders, SearchProvidersInterface>()(
  '@botroom/tools/SearchProviders',
) {}

export type ResultLister = (
  raw: ProviderResult[],
  scope: string | null,
  max: number,
) => SearchResult[];

export interface PublicSearchRequest {
  readonly account: string;
  readonly query: CheckedQuery;
  readonly preference: SearchRoutingPreference;
  readonly scope?: SearchScope;
  readonly listResults: ResultLister;
}

export type RoutedSearchResult =
  | {
      readonly status: 'ok';
      readonly provider: PublicSearchProvider;
      readonly tried: ReadonlyArray<PublicSearchProvider>;
      readonly cached: boolean;
      readonly results: SearchResult[];
    }
  | {
      readonly status: 'no_results';
      readonly provider: PublicSearchProvider;
      readonly tried: ReadonlyArray<PublicSearchProvider>;
      readonly cached: boolean;
    };

export interface SearchRoutingInterface {
  readonly search: (
    request: PublicSearchRequest,
  ) => Effect.Effect<RoutedSearchResult, SearchRoutingError>;
}

export class SearchRouting extends Context.Service<SearchRouting, SearchRoutingInterface>()(
  '@botroom/tools/SearchRouting',
) {}

const withAbortSignal = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  signal: AbortSignal | undefined,
): Effect.Effect<A, E, R> => {
  if (!signal) return effect;
  if (signal.aborted) return Effect.interrupt;
  const onAbort = Effect.callback<never>((resume) => {
    if (signal.aborted) {
      resume(Effect.interrupt);
      return;
    }
    const handler = () => resume(Effect.interrupt);
    signal.addEventListener('abort', handler, { once: true });
    return Effect.sync(() => signal.removeEventListener('abort', handler));
  });
  return Effect.raceFirst(effect, onAbort);
};

const blendWinnerProvider = (
  successes: ReadonlyArray<{
    readonly provider: PublicSearchProvider;
    readonly results: ReadonlyArray<ProviderResult>;
  }>,
  firstUrl: string,
): PublicSearchProvider | undefined => {
  const firstKey = dedupeUrlKey(firstUrl);
  return successes.find((entry) =>
    entry.results.some((item) => {
      if (!item || typeof item !== 'object') return false;
      const url = normaliseUrl(item.url);
      return url !== null && dedupeUrlKey(url) === firstKey;
    }),
  )?.provider;
};

export const makeSearchProvidersLayer = (
  config: SearchProvidersConfig,
): Layer.Layer<SearchProviders> =>
  Layer.succeed(
    SearchProviders,
    SearchProviders.of({
      search: Effect.fn('SearchProviders.search')(function* (provider, input) {
        return yield* Match.value(provider).pipe(
          Match.when('tavily', () => config.providers.tavily(input)),
          Match.when('exa', () => config.providers.exa(input)),
          Match.exhaustive,
        );
      }),
      authorize: config.authorize ?? Effect.fn('SearchProviders.authorize')(() => Effect.void),
    }),
  );

export const makeSearchRouting: Effect.Effect<SearchRoutingInterface, never, SearchProviders> =
  Effect.gen(function* () {
    const providers = yield* SearchProviders;

    const runPriority = Effect.fn('SearchRouting.priority')(function* (
      account: string,
      query: CheckedQuery,
      preference: SearchRoutingPreference,
      scope: SearchScope,
      listResults: ResultLister,
    ) {
      const runScope = scope.rootRunId ?? scope.runId ?? null;
      const tried: PublicSearchProvider[] = [];
      const failures: ProviderFailureRecord[] = [];
      const empties: Array<{ readonly provider: PublicSearchProvider; readonly cached: boolean }> =
        [];

      for (const provider of preference.order) {
        if (scope.signal?.aborted) return yield* Effect.interrupt;
        tried.push(provider);
        const outcome = yield* providers.search(provider, { account, query, scope });
        const matched = Match.value(outcome).pipe(
          Match.when({ status: 'ok' }, (ok) => {
            const results = listResults([...ok.results], runScope, query.maxResults);
            if (results.length > 0) {
              return {
                status: 'ok',
                provider,
                tried,
                cached: ok.cached,
                results,
              } satisfies RoutedSearchResult;
            }
            empties.push({ provider, cached: ok.cached });
            return null;
          }),
          Match.when({ status: 'no_key' }, (failed) => {
            failures.push({ provider, ...failed });
            return null;
          }),
          Match.when({ status: 'provider_error' }, (failed) => {
            failures.push({ provider, ...failed });
            return null;
          }),
          Match.exhaustive,
        );
        if (matched) return matched;
      }

      const firstEmpty = empties[0];
      if (firstEmpty) {
        return {
          status: 'no_results',
          provider: firstEmpty.provider,
          tried,
          cached: firstEmpty.cached,
        } satisfies RoutedSearchResult;
      }
      return yield* new SearchProvidersFailedError({
        strategy: 'priority',
        tried,
        failures,
        message: failures[0]?.message ?? 'No public web search provider could complete the query.',
      });
    });

    const runBlend = Effect.fn('SearchRouting.blend')(function* (
      account: string,
      query: CheckedQuery,
      preference: SearchRoutingPreference,
      scope: SearchScope,
      listResults: ResultLister,
    ) {
      const outcomes = yield* Effect.forEach(
        preference.order,
        (provider) =>
          providers
            .search(provider, { account, query, scope })
            .pipe(Effect.map((outcome) => ({ provider, outcome }))),
        { concurrency: 'unbounded' },
      );

      const tried = [...preference.order];
      const successes: Array<{
        readonly provider: PublicSearchProvider;
        readonly results: ReadonlyArray<ProviderResult>;
        readonly cached: boolean;
      }> = [];
      const failures: ProviderFailureRecord[] = [];

      for (const { provider, outcome } of outcomes) {
        Match.value(outcome).pipe(
          Match.when({ status: 'ok' }, (ok) => {
            successes.push({ provider, results: ok.results, cached: ok.cached });
          }),
          Match.when({ status: 'no_key' }, (failed) => {
            failures.push({ provider, ...failed });
          }),
          Match.when({ status: 'provider_error' }, (failed) => {
            failures.push({ provider, ...failed });
          }),
          Match.exhaustive,
        );
      }

      const firstSuccess = successes[0];
      if (!firstSuccess) {
        return yield* new SearchProvidersFailedError({
          strategy: 'blend',
          tried,
          failures,
          message:
            failures[0]?.message ?? 'No public web search provider could complete the query.',
        });
      }

      const runScope = scope.rootRunId ?? scope.runId ?? null;
      const nonEmpty = successes.filter((entry) => entry.results.length > 0);
      const merged = interleaveProviderBatches(nonEmpty.map((entry) => entry.results));
      const results = listResults(merged, runScope, query.maxResults);
      const allCached = successes.every((entry) => entry.cached);
      const firstResult = results[0];
      if (firstResult) {
        return {
          status: 'ok',
          provider:
            blendWinnerProvider(nonEmpty, firstResult.url) ??
            nonEmpty[0]?.provider ??
            firstSuccess.provider,
          tried,
          cached: allCached,
          results,
        } satisfies RoutedSearchResult;
      }
      return {
        status: 'no_results',
        provider: firstSuccess.provider,
        tried,
        cached: allCached,
      } satisfies RoutedSearchResult;
    });

    const search = Effect.fn('SearchRouting.search')(function* (request: PublicSearchRequest) {
      const account = yield* Schema.decodeEffect(TrimmedAccount)(request.account);
      const preference = yield* Schema.decodeEffect(SearchRoutingPreference)(request.preference);
      const scope = request.scope ?? {};
      const dispatch = Effect.gen(function* () {
        yield* providers.authorize({ account, query: request.query, preference, scope });
        return yield* Match.value(preference.strategy).pipe(
          Match.when('priority', () =>
            runPriority(account, request.query, preference, scope, request.listResults),
          ),
          Match.when('blend', () =>
            runBlend(account, request.query, preference, scope, request.listResults),
          ),
          Match.exhaustive,
        );
      });
      return yield* withAbortSignal(dispatch, scope.signal);
    });

    return SearchRouting.of({ search });
  });

export const searchRoutingLayer: Layer.Layer<SearchRouting, never, SearchProviders> = Layer.effect(
  SearchRouting,
  makeSearchRouting,
);
