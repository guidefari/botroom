import type { DatabaseSync } from 'node:sqlite';
import { Cause, Effect, Exit, Layer, ManagedRuntime, Match, Redacted } from 'effect';
import { CORRUPT_SEARCH_PREFERENCE_CODE } from '../../contracts/index.ts';
import type { SpendHoldHandle } from '../spend/index.ts';
import { fenceSafe } from '../trust/index.ts';
import { ExaProvider } from './exa-provider.ts';
import type { ExaProviderError } from './exa-provider.ts';
import { EXA_SEARCH } from './exa-search.ts';
import { SearchConfiguration, searchConfigurationLayer } from './search-configuration.ts';
import type { SearchConfigurationError } from './search-configuration.ts';
import { prepareSearchPlan } from './search-plan-scope.ts';
import type { SearchAvailabilityValue } from '../../contracts/index.ts';
import type { Credentials } from '../vault/index.ts';
import type { SearchPlan } from './search-plan.ts';
import { DEFAULT_SEARCH_PROVIDER, searchProvider } from './search-registry.ts';
import type { SearchProvider } from './search-registry.ts';
import {
  SearchDeniedError,
  SearchProviders,
  SearchRouting,
  searchRoutingLayer,
} from './search-routing.ts';
import type {
  ProviderSearchInput,
  ProviderSearchOutcome,
  PublicSearchProvider,
  PublicSearchRequest,
  RoutedSearchResult,
  SearchRoutingError,
} from './search-routing.ts';
import { LIMITS, NO_SEARCH_GUIDANCE, UNTRUSTED_NOTE } from './web-search-query.ts';
import type {
  CheckedQuery,
  ProviderResult,
  SearchOutcome,
  SearchResult,
  SearchScope,
} from './web-search-query.ts';
import type {
  MeteredProviderCallOutcome,
  MeteredProviderOutcome,
  MeteredProviderSpec,
} from './web-search.ts';
import { WebSearchError } from './web-search-settings.ts';

export interface SearchRuntimeHost {
  readonly keys: { readonly db: DatabaseSync };
  readonly credentials: Pick<Credentials, 'forAccount'>;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly now: () => number;
  readonly timeoutMs: number;
  base(spec: Pick<SearchProvider, 'id' | 'base'>): string;
  call(
    spec: SearchProvider,
    key: string,
    checked: CheckedQuery,
    hold: SpendHoldHandle,
    signal?: AbortSignal,
  ): Promise<MeteredProviderCallOutcome>;
  queryProvider(
    account: string,
    provider: MeteredProviderSpec,
    checked: CheckedQuery,
    execute: (key: string, hold: SpendHoldHandle) => Promise<MeteredProviderCallOutcome>,
    scope?: SearchScope,
  ): Promise<MeteredProviderOutcome>;
  listResults(
    raw: ProviderResult[],
    scope: string | null,
    max: number,
    onAccept?: (rawIndex: number) => void,
  ): SearchResult[];
}

export interface SearchRuntime {
  availability(account: string, hostExaConfigured: boolean): SearchAvailabilityValue;
  plan(
    account: string,
    hostExaConfigured: boolean,
  ): Exit.Exit<SearchPlan, SearchConfigurationError>;
  prepare(
    account: string,
    checked: CheckedQuery,
    scope: SearchScope,
    hostExa: boolean,
  ): { plan: SearchPlan; scope: SearchScope } | { refused: SearchOutcome };
  searchPlanned(
    account: string,
    checked: CheckedQuery,
    scope: SearchScope,
    plan: SearchPlan,
  ): Promise<SearchOutcome | null>;
}

const CORRUPT_PREFERENCE_MESSAGE =
  'Your saved web search routing preference can’t be read. Reset it to automatic to recover.';

function requireProvider(id: PublicSearchProvider): SearchProvider {
  const spec = searchProvider(id);
  if (!spec) throw new WebSearchError('Unknown search provider.');
  return spec;
}

export function tavilyMeteredSpec(spec: SearchProvider): MeteredProviderSpec {
  return {
    ...spec,
    missingKeyMessage: `Web search isn’t set up. The person can add a ${spec.label} key in Settings → Tools → Web search (1,000 free searches a month). ${NO_SEARCH_GUIDANCE}`,
    costQuantity: { searches: 1, credits: 1 },
    costMeta: { depth: 'basic' },
  };
}

function policyDeniedMessage(provider: PublicSearchProvider): string {
  return `Policy denied ${searchProvider(provider)?.label ?? provider}.`;
}

function callPolicyGate(
  gate: ((provider: PublicSearchProvider) => boolean) | undefined,
  provider: PublicSearchProvider,
): boolean {
  if (typeof gate !== 'function') return false;
  try {
    return gate(provider) === true;
  } catch {
    return false;
  }
}

function mapExaError(error: ExaProviderError): MeteredProviderCallOutcome {
  return Match.value(error).pipe(
    Match.tag('ExaRejectedError', (item): MeteredProviderCallOutcome => ({
      error: {
        status: 'no_key',
        reason: 'rejected',
        message: item.message,
      },
    })),
    Match.tag(
      'ExaRateLimitError',
      'ExaTransportError',
      'ExaTimeoutError',
      'ExaHttpError',
      'ExaDecodeError',
      (item): MeteredProviderCallOutcome => ({
        error: {
          status: 'provider_error',
          retryable: item.retryable,
          tried: [EXA_SEARCH],
          message: item.message,
        },
      }),
    ),
    Match.exhaustive,
  );
}

const runMeteredProvider = Effect.fn('SearchRuntime.queryProvider')(function* (
  host: SearchRuntimeHost,
  provider: PublicSearchProvider,
  spec: MeteredProviderSpec,
  input: ProviderSearchInput,
  dispatch: (
    key: string,
    hold: SpendHoldHandle,
    signal: AbortSignal,
  ) => Promise<MeteredProviderCallOutcome>,
) {
  const outcome = yield* Effect.callback<MeteredProviderOutcome>((resume) => {
    const controller = new AbortController();
    const signal = input.scope.signal
      ? AbortSignal.any([controller.signal, input.scope.signal])
      : controller.signal;
    let settled = false;
    const finish = (effect: Effect.Effect<MeteredProviderOutcome>) => {
      if (settled) return;
      settled = true;
      resume(effect);
    };

    void host
      .queryProvider(
        input.account,
        spec,
        input.query,
        async (key, hold) => {
          signal.throwIfAborted();
          if (provider === EXA_SEARCH && !key.trim()) {
            return {
              error: {
                status: 'no_key',
                reason: 'rejected',
                message: 'Exa API key is missing.',
              },
            };
          }
          if (!callPolicyGate(input.scope.recordProviderUse, provider)) {
            return {
              error: {
                status: 'refused',
                reason: 'policy',
                message: policyDeniedMessage(provider),
              },
            };
          }
          return dispatch(key, hold, signal);
        },
        { ...input.scope, signal },
      )
      .then(
        (result) => finish(Effect.succeed(result)),
        (cause: unknown) => {
          if (signal.aborted) {
            finish(Effect.interrupt);
            return;
          }
          finish(Effect.die(cause));
        },
      );

    return Effect.sync(() => {
      controller.abort();
    });
  });

  return yield* Match.value(outcome).pipe(
    Match.when({ status: 'ok' }, (ok): Effect.Effect<ProviderSearchOutcome, SearchDeniedError> =>
      Effect.succeed({ status: 'ok', results: ok.results, cached: ok.cached }),
    ),
    Match.whenOr(
      { status: 'no_key' },
      { status: 'provider_error' },
      (failed): Effect.Effect<ProviderSearchOutcome, SearchDeniedError> =>
        Effect.succeed({
          status: failed.status,
          message: failed.message,
          ...(failed.reason !== undefined ? { reason: failed.reason } : {}),
          ...(failed.retryable !== undefined ? { retryable: failed.retryable } : {}),
        }),
    ),
    Match.when(
      { status: 'over_cap' },
      (denied): Effect.Effect<ProviderSearchOutcome, SearchDeniedError> =>
        Effect.fail(
          new SearchDeniedError({
            reason: denied.reason,
            provider,
            message: denied.message,
          }),
        ),
    ),
    Match.when(
      { status: 'refused' },
      (denied): Effect.Effect<ProviderSearchOutcome, SearchDeniedError> =>
        Effect.fail(
          new SearchDeniedError({
            reason: 'policy',
            provider,
            message: denied.message,
          }),
        ),
    ),
    Match.exhaustive,
  );
});

function mapRoutedSuccess(query: string, routed: RoutedSearchResult): SearchOutcome {
  return Match.value(routed).pipe(
    Match.when({ status: 'ok' }, (ok): SearchOutcome => ({
      status: 'ok',
      query,
      provider: ok.provider,
      tried: [...ok.tried],
      cached: ok.cached,
      results: ok.results,
      note: UNTRUSTED_NOTE,
    })),
    Match.when({ status: 'no_results' }, (empty): SearchOutcome => ({
      status: 'no_results',
      query,
      provider: empty.provider,
      tried: [...empty.tried],
      cached: empty.cached,
      message: 'No results. Try different words, or drop freshness or site.',
    })),
    Match.exhaustive,
  );
}

function mapRoutingFailure(
  query: string,
  error: SearchRoutingError | SearchConfigurationError,
): SearchOutcome {
  return Match.value(error).pipe(
    Match.tag('SearchDeniedError', (denied): SearchOutcome =>
      Match.value(denied.reason).pipe(
        Match.when('policy', (): SearchOutcome => ({
          status: 'refused',
          query,
          ...(denied.provider !== undefined ? { provider: denied.provider } : {}),
          reason: 'policy',
          message: denied.message,
        })),
        Match.whenOr('budget', 'overall', (reason): SearchOutcome => ({
          status: 'over_cap',
          query,
          ...(denied.provider !== undefined ? { provider: denied.provider } : {}),
          reason,
          message: denied.message,
        })),
        Match.exhaustive,
      ),
    ),
    Match.tag('SearchProvidersFailedError', (failed): SearchOutcome => {
      const primary =
        failed.failures.find((entry) => entry.status === 'provider_error') ?? failed.failures[0];
      if (!primary) {
        return {
          status: 'provider_error',
          query,
          tried: [...failed.tried],
          message: failed.message,
        };
      }
      return {
        status: primary.status,
        query,
        provider: primary.provider,
        tried: [...failed.tried],
        failures: failed.failures.map((entry) => ({ ...entry })),
        ...(primary.reason !== undefined ? { reason: primary.reason } : {}),
        ...(primary.retryable !== undefined ? { retryable: primary.retryable } : {}),
        message: primary.message,
      };
    }),
    Match.tag('SchemaError', (): SearchOutcome => ({
      status: 'refused',
      query,
      reason: CORRUPT_SEARCH_PREFERENCE_CODE,
      message: CORRUPT_PREFERENCE_MESSAGE,
    })),
    Match.tag('SearchConfigurationError', (failed): SearchOutcome => ({
      status: 'refused',
      query,
      reason: failed.code,
      message: failed.message,
    })),
    Match.exhaustive,
  );
}

export function createSearchRuntime(host: SearchRuntimeHost): SearchRuntime {
  const tavilySpec = requireProvider(DEFAULT_SEARCH_PROVIDER);
  const exaSpec = requireProvider(EXA_SEARCH);
  const tavilyMetered = tavilyMeteredSpec(tavilySpec);
  const exaMetered: MeteredProviderSpec = {
    ...exaSpec,
    costQuantity: { searches: 1 },
    costMeta: { mode: 'auto' },
  };

  const exaLayer = ExaProvider.layer({
    base: host.base(exaSpec),
    now: () => host.now(),
    timeoutMs: host.timeoutMs,
  });

  const providersLayer: Layer.Layer<SearchProviders, never, ExaProvider> = Layer.effect(
    SearchProviders,
    Effect.gen(function* () {
      const exa = yield* ExaProvider;
      return SearchProviders.of({
        authorize: Effect.fn('SearchRuntime.authorize')(function* (input) {
          for (const provider of input.preference.order) {
            if (
              !callPolicyGate(input.scope.authorizeProvider, provider) ||
              typeof input.scope.recordProviderUse !== 'function'
            ) {
              return yield* new SearchDeniedError({
                reason: 'policy',
                provider,
                message: policyDeniedMessage(provider),
              });
            }
          }
        }),
        search: Effect.fn('SearchRuntime.searchProvider')(function* (provider, input) {
          const runExit = Effect.runPromiseExitWith(yield* Effect.context<never>());
          return yield* Match.value(provider).pipe(
            Match.when('tavily', () =>
              runMeteredProvider(host, 'tavily', tavilyMetered, input, (key, hold, signal) =>
                host.call(tavilySpec, key, input.query, hold, signal),
              ),
            ),
            Match.when('exa', () =>
              runMeteredProvider(host, EXA_SEARCH, exaMetered, input, async (key, hold, signal) => {
                const exit = await runExit(
                  exa.search({
                    apiKey: Redacted.make(key),
                    query: input.query,
                    signal,
                    fetch: hold.fetch(host.fetchImpl),
                  }),
                );
                if (Exit.isSuccess(exit)) return { results: exit.value };
                if (Cause.hasInterruptsOnly(exit.cause)) {
                  signal.throwIfAborted();
                  throw new DOMException('The operation was aborted.', 'AbortError');
                }
                const failure = Cause.findErrorOption(exit.cause);
                if (failure._tag === 'Some') return mapExaError(failure.value);
                throw Cause.squash(exit.cause);
              }),
            ),
            Match.exhaustive,
          );
        }),
      });
    }),
  );

  const runtime = ManagedRuntime.make(
    Layer.merge(
      searchRoutingLayer.pipe(Layer.provide(providersLayer), Layer.provide(exaLayer)),
      searchConfigurationLayer({ db: host.keys.db, credentials: host.credentials }),
    ),
  );

  return {
    availability(account, hostExaConfigured) {
      return runtime.runSync(
        Effect.flatMap(SearchConfiguration, (configuration) =>
          configuration.availability(account, hostExaConfigured),
        ),
      );
    },
    plan(account, hostExaConfigured) {
      return runtime.runSyncExit(
        Effect.flatMap(SearchConfiguration, (configuration) =>
          configuration.plan(account, hostExaConfigured),
        ),
      );
    },
    prepare(account, checked, scope, hostExa) {
      const exit = runtime.runSyncExit(prepareSearchPlan(account, scope, hostExa));
      if (Exit.isSuccess(exit)) {
        const { plan, validate } = exit.value;
        const validateSearchPlan = () => Exit.isSuccess(runtime.runSyncExit(validate));
        const bound: SearchScope = { ...scope, validateSearchPlan };
        const record = scope.recordProviderUse;
        if (record)
          bound.recordProviderUse = (provider) => record(provider) && validateSearchPlan();
        return { plan, scope: bound };
      }
      const failure = Cause.findErrorOption(exit.cause);
      if (failure._tag === 'None') throw Cause.squash(exit.cause);
      return {
        refused: mapRoutingFailure(fenceSafe(checked.query, LIMITS.queryChars), failure.value),
      };
    },
    async searchPlanned(account, checked, scope, plan) {
      scope.signal?.throwIfAborted();
      const query = fenceSafe(checked.query, LIMITS.queryChars);
      const preference = Match.value(plan).pipe(
        Match.when({ mode: 'explicit' }, (value) => ({
          strategy: value.strategy,
          order: value.order,
        })),
        Match.when({ mode: 'automatic' }, (value): PublicSearchRequest['preference'] | null => {
          if (!value.order.some((provider) => provider === EXA_SEARCH)) return null;
          return { strategy: value.strategy, order: value.order };
        }),
        Match.exhaustive,
      );
      if (preference === null) return null;

      const exit = await runtime.runPromiseExit(
        Effect.flatMap(SearchRouting, (routing) =>
          routing.search({
            account,
            query: checked,
            preference,
            scope,
            listResults: host.listResults.bind(host),
          }),
        ),
      );
      if (Exit.isSuccess(exit)) return mapRoutedSuccess(query, exit.value);
      if (Cause.hasInterruptsOnly(exit.cause)) {
        scope.signal?.throwIfAborted();
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      const failure = Cause.findErrorOption(exit.cause);
      if (failure._tag === 'Some') return mapRoutingFailure(query, failure.value);
      throw Cause.squash(exit.cause);
    },
  };
}
