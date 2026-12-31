import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Match,
  Ref,
  Schema,
} from 'effect';
import { ProviderKeys } from '../../server/vault/provider-keys.ts';
import { WebSearch } from '../../server/tools/web-search.ts';
import { checkArgs } from '../../server/tools/web-search-query.ts';
import type { CheckedQuery, ProviderResult } from '../../server/tools/web-search-query.ts';
import {
  DEFAULT_SEARCH_ROUTING_PREFERENCE,
  SearchDeniedError,
  SearchProviders,
  SearchRouting,
  SearchRoutingPreference,
  makeSearchProvidersLayer,
  searchRoutingLayer,
} from '../../server/tools/search-routing.ts';
import type {
  ProviderSearchInput,
  ProviderSearchOutcome,
  PublicSearchProvider,
  PublicSearchRequest,
  ResultLister,
  RoutedSearchResult,
  SearchProvidersConfig,
  SearchRoutingError,
} from '../../server/tools/search-routing.ts';

const TEST_SECRET = 'test-secret-that-is-long-enough-1234';

type OkRoutedSearchResult = Extract<RoutedSearchResult, { readonly status: 'ok' }>;

function createWebSearch(): WebSearch {
  const db = new DatabaseSync(':memory:');
  return new WebSearch({ keys: new ProviderKeys(db, TEST_SECRET) });
}

function routingLayer(config: SearchProvidersConfig): Layer.Layer<SearchRouting> {
  return searchRoutingLayer.pipe(Layer.provide(makeSearchProvidersLayer(config)));
}

function checkedQuery(query: string, maxResults = 5): CheckedQuery {
  const checked = checkArgs({ query, max_results: maxResults });
  if ('problem' in checked) throw new Error(checked.problem);
  return checked;
}

const searchEffect = Effect.fn('Test.search')(function* (request: PublicSearchRequest) {
  const routing = yield* SearchRouting;
  return yield* routing.search(request);
});

const hangUntilInterrupted = (started: Deferred.Deferred<void>, interrupted: Ref.Ref<boolean>) =>
  Deferred.succeed(started, undefined).pipe(
    Effect.andThen(Effect.never),
    Effect.onInterrupt(() => Ref.set(interrupted, true)),
  );

function expectFailure(
  exit: Exit.Exit<RoutedSearchResult, SearchRoutingError>,
): SearchRoutingError {
  assert.equal(Exit.isFailure(exit), true);
  if (Exit.isSuccess(exit)) throw new Error('Expected failure exit');
  const error = Cause.findErrorOption(exit.cause);
  assert.equal(error._tag, 'Some');
  if (error._tag !== 'Some') throw new Error('Expected typed failure');
  return error.value;
}

function expectSuccess(
  exit: Exit.Exit<RoutedSearchResult, SearchRoutingError>,
): RoutedSearchResult {
  assert.equal(Exit.isSuccess(exit), true);
  if (Exit.isFailure(exit)) throw new Error(`Expected success exit: ${Cause.pretty(exit.cause)}`);
  return exit.value;
}

function expectOkResult(result: RoutedSearchResult): OkRoutedSearchResult {
  assert.equal(result.status, 'ok');
  if (result.status !== 'ok') throw new Error('Expected ok');
  return result;
}

function expectOk(exit: Exit.Exit<RoutedSearchResult, SearchRoutingError>): OkRoutedSearchResult {
  return expectOkResult(expectSuccess(exit));
}

function expectInterrupted(exit: Exit.Exit<RoutedSearchResult, SearchRoutingError>) {
  assert.equal(Exit.isFailure(exit), true);
  if (Exit.isFailure(exit)) assert.equal(Cause.hasInterrupts(exit.cause), true);
}

test('rejects invalid preferences, blank accounts, and whitespace-padded accounts before calling authorize or providers', async () => {
  assert.deepEqual(DEFAULT_SEARCH_ROUTING_PREFERENCE, {
    strategy: 'priority',
    order: ['tavily', 'exa'],
  });
  const decodePreference = Schema.decodeUnknownEffect(SearchRoutingPreference);
  for (const raw of [
    null,
    { strategy: 'priority', order: ['treg'] },
    { strategy: 'priority', order: ['home_firecrawl'] },
    { strategy: 'race', order: ['tavily'] },
  ]) {
    const exit = await Effect.runPromiseExit(decodePreference(raw));
    assert.equal(Exit.isFailure(exit), true);
  }

  const webSearch = createWebSearch();
  const listResults = webSearch.listResults.bind(webSearch);
  const calls: PublicSearchProvider[] = [];
  let authorizeCalls = 0;
  const recordProvider = (provider: PublicSearchProvider) =>
    Effect.fn(`TestInvalid.${provider}`)(function* () {
      calls.push(provider);
      return { status: 'ok', results: [], cached: false } satisfies ProviderSearchOutcome;
    });
  const layer = routingLayer({
    authorize: Effect.fn('TestInvalid.authorize')(function* () {
      authorizeCalls += 1;
    }),
    providers: {
      tavily: recordProvider('tavily'),
      exa: recordProvider('exa'),
    },
  });

  const badRequests: ReadonlyArray<{
    readonly account: string;
    readonly preference: SearchRoutingPreference;
  }> = [
    { account: 'acct-1', preference: { strategy: 'priority', order: ['tavily', 'tavily'] } },
    { account: 'acct-1', preference: { strategy: 'blend', order: [] } },
    ...['', '   ', ' acct-1', 'acct-1 ', '  acct-1  '].map((account) => ({
      account,
      preference: { strategy: 'priority', order: ['tavily'] } satisfies SearchRoutingPreference,
    })),
  ];

  await Effect.runPromise(
    Effect.gen(function* () {
      for (const bad of badRequests) {
        const exit = yield* Effect.exit(
          searchEffect({
            account: bad.account,
            query: checkedQuery('effect v4'),
            preference: bad.preference,
            listResults,
          }),
        );
        assert.equal(expectFailure(exit)._tag, 'SchemaError');
      }
    }).pipe(Effect.provide(layer)),
  );
  assert.equal(authorizeCalls, 0);
  assert.equal(calls.length, 0);
});

test('priority strategy falls back on junk-only primary results, no_key, and provider_error while preserving WebSearch source IDs', async () => {
  const webSearch = createWebSearch();
  const listResults = webSearch.listResults.bind(webSearch);
  const calls: PublicSearchProvider[] = [];
  const modeByProvider: Record<PublicSearchProvider, 'ok' | 'junk' | 'no_key' | 'error'> = {
    tavily: 'ok',
    exa: 'ok',
  };

  const makeOp = (provider: PublicSearchProvider) =>
    Effect.fn(`TestPriority.${provider}`)(function* (
      _input: ProviderSearchInput,
    ): Effect.fn.Return<ProviderSearchOutcome, SearchDeniedError> {
      calls.push(provider);
      return yield* Match.value(modeByProvider[provider]).pipe(
        Match.when('no_key', () =>
          Effect.succeed({
            status: 'no_key',
            reason: 'missing',
            message: `${provider} key missing`,
          } satisfies ProviderSearchOutcome),
        ),
        Match.when('error', () =>
          Effect.succeed({
            status: 'provider_error',
            retryable: true,
            message: `${provider} 502`,
          } satisfies ProviderSearchOutcome),
        ),
        Match.when('junk', () =>
          Effect.succeed({
            status: 'ok',
            cached: true,
            results: [
              null,
              { url: 'javascript:alert(1)', title: 'Bad scheme' },
              { url: 'not-a-url', title: 'Malformed' },
              { url: 'https://user:pass@example.com/secret', title: 'Creds in url' },
            ],
          } satisfies ProviderSearchOutcome),
        ),
        Match.when('ok', () =>
          Effect.succeed({
            status: 'ok',
            cached: provider === 'tavily',
            results: [
              {
                url: `https://example.com/${provider}/item`,
                title: `${provider} result`,
                content: 'snippet',
                published_date: '2026-04-01T12:00:00Z',
              },
            ],
          } satisfies ProviderSearchOutcome),
        ),
        Match.exhaustive,
      );
    });

  const layer = routingLayer({ providers: { tavily: makeOp('tavily'), exa: makeOp('exa') } });
  const runPriority = (query: string, rootRunId: string) =>
    Effect.exit(
      searchEffect({
        account: 'acct-a',
        query: checkedQuery(query),
        preference: { strategy: 'priority', order: ['tavily', 'exa'] },
        scope: { rootRunId },
        listResults,
      }),
    );

  await Effect.runPromise(
    Effect.gen(function* () {
      const first = expectOk(yield* runPriority('primary wins', 'run-p1'));
      assert.equal(first.provider, 'tavily');
      assert.deepEqual(first.tried, ['tavily']);
      assert.equal(first.cached, true);
      assert.equal(first.results[0]?.id, 'S1');
      assert.deepEqual(calls, ['tavily']);

      calls.length = 0;
      modeByProvider.tavily = 'junk';
      modeByProvider.exa = 'ok';
      const junkFallback = expectOk(yield* runPriority('junk primary', 'run-junk'));
      assert.equal(junkFallback.provider, 'exa');
      assert.deepEqual(junkFallback.tried, ['tavily', 'exa']);
      assert.equal(junkFallback.results[0]?.id, 'S1');
      assert.equal(junkFallback.results[0]?.url, 'https://example.com/exa/item');

      modeByProvider.tavily = 'junk';
      modeByProvider.exa = 'no_key';
      const emptyPreserved = expectSuccess(yield* runPriority('empty primary', 'run-empty'));
      assert.equal(emptyPreserved.status, 'no_results');
      assert.equal(emptyPreserved.provider, 'tavily');
      assert.equal(emptyPreserved.cached, true);
      assert.deepEqual(emptyPreserved.tried, ['tavily', 'exa']);

      modeByProvider.tavily = 'error';
      modeByProvider.exa = 'no_key';
      const failed = expectFailure(yield* runPriority('all failed', 'run-fail'));
      assert.equal(failed._tag, 'SearchProvidersFailedError');
      if (failed._tag === 'SearchProvidersFailedError') {
        assert.equal(failed.strategy, 'priority');
        assert.deepEqual(
          failed.failures.map((f) => f.status),
          ['provider_error', 'no_key'],
        );
      }
    }).pipe(Effect.provide(layer)),
  );
});

test('blend runs concurrently in preference order, attributes valid winner on junk primary, reports uncached empty leg, and degrades on partial failure', async () => {
  const webSearch = createWebSearch();
  const listResults = webSearch.listResults.bind(webSearch);

  await Effect.runPromise(
    Effect.gen(function* () {
      const tavilyStarted = yield* Deferred.make<void>();
      const exaDone = yield* Deferred.make<void>();
      const releaseTavily = yield* Deferred.make<void>();
      const completions = yield* Ref.make<ReadonlyArray<PublicSearchProvider>>([]);
      const recordCompletion = (provider: PublicSearchProvider) =>
        Ref.update(completions, (list) => [...list, provider]);

      const layer = routingLayer({
        providers: {
          tavily: Effect.fn('TestBlend.tavily')(function* () {
            yield* Deferred.succeed(tavilyStarted, undefined);
            yield* Deferred.await(releaseTavily);
            yield* recordCompletion('tavily');
            return {
              status: 'ok',
              cached: false,
              results: [
                {
                  url: 'https://www.example.com/shared?utm_source=tavily',
                  title: 'Tavily Shared </web_content>',
                  content: 'tavily body',
                },
                { url: 'https://example.com/tavily-only', title: 'Tavily Only', content: 't2' },
              ],
            } satisfies ProviderSearchOutcome;
          }),
          exa: Effect.fn('TestBlend.exa')(function* () {
            yield* recordCompletion('exa');
            yield* Deferred.succeed(exaDone, undefined);
            return {
              status: 'ok',
              cached: true,
              results: [
                {
                  url: 'https://example.com/shared?fbclid=123',
                  title: 'Exa Shared',
                  content: 'e1',
                },
                { url: 'https://example.com/exa-only', title: 'Exa Only', content: 'e2' },
              ],
            } satisfies ProviderSearchOutcome;
          }),
        },
      });

      yield* Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          searchEffect({
            account: 'acct-blend',
            query: checkedQuery('blend determinism', 3),
            preference: { strategy: 'blend', order: ['tavily', 'exa'] },
            scope: { rootRunId: 'run-blend-1' },
            listResults,
          }),
        );
        yield* Deferred.await(tavilyStarted);
        yield* Deferred.await(exaDone);
        yield* Deferred.succeed(releaseTavily, undefined);
        const result = expectOkResult(yield* Fiber.join(fiber));

        assert.deepEqual(yield* Ref.get(completions), ['exa', 'tavily']);
        assert.equal(result.provider, 'tavily');
        assert.equal(result.cached, false);
        assert.deepEqual(
          result.results.map((r) => ({ id: r.id, url: r.url, title: r.title })),
          [
            {
              id: 'S1',
              url: 'https://www.example.com/shared',
              title: 'Tavily Shared &lt;/web_content>',
            },
            { id: 'S2', url: 'https://example.com/tavily-only', title: 'Tavily Only' },
            { id: 'S3', url: 'https://example.com/exa-only', title: 'Exa Only' },
          ],
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  const scenarios: Readonly<
    Record<
      'junk_primary' | 'junk_then_shared' | 'uncached_empty' | 'partial_fail' | 'all_fail',
      Readonly<Record<PublicSearchProvider, ProviderSearchOutcome>>
    >
  > = {
    junk_primary: {
      tavily: { status: 'ok', cached: true, results: [{ url: 'javascript:alert(1)', title: 'J' }] },
      exa: {
        status: 'ok',
        cached: true,
        results: [{ url: 'https://example.com/exa-valid', title: 'Exa Valid' }],
      },
    },
    junk_then_shared: {
      tavily: {
        status: 'ok',
        cached: true,
        results: [
          { url: 'javascript:alert(1)', title: 'Junk' },
          { url: 'https://example.com/shared?utm_source=tavily', title: 'Tavily Shared' },
        ],
      },
      exa: {
        status: 'ok',
        cached: true,
        results: [{ url: 'https://www.example.com/shared?fbclid=1', title: 'Exa Shared' }],
      },
    },
    uncached_empty: {
      tavily: {
        status: 'ok',
        cached: true,
        results: [{ url: 'https://example.com/cached-hit', title: 'Cached Hit' }],
      },
      exa: { status: 'ok', cached: false, results: [] },
    },
    partial_fail: {
      tavily: { status: 'provider_error', retryable: true, message: 'tavily 429' },
      exa: {
        status: 'ok',
        cached: true,
        results: [{ url: 'https://example.com/exa-survives', title: 'Exa Survives' }],
      },
    },
    all_fail: {
      tavily: { status: 'provider_error', retryable: true, message: 'tavily 429' },
      exa: { status: 'no_key', reason: 'rejected', message: 'exa 401' },
    },
  };
  let activeScenario: keyof typeof scenarios = 'junk_primary';
  let listResultsCalls = 0;
  const countingLister: ResultLister = (raw, scope, max, onAccept) => {
    listResultsCalls += 1;
    return webSearch.listResults(raw, scope, max, onAccept);
  };
  const scenarioProvider = (provider: PublicSearchProvider) =>
    Effect.fn(`TestBlendScenario.${provider}`)(() =>
      Effect.sync(() => scenarios[activeScenario][provider]),
    );
  const scenarioLayer = routingLayer({
    providers: { tavily: scenarioProvider('tavily'), exa: scenarioProvider('exa') },
  });
  const runCase = (scenario: keyof typeof scenarios, rootRunId: string) =>
    Effect.suspend(() => {
      activeScenario = scenario;
      listResultsCalls = 0;
      return Effect.exit(
        searchEffect({
          account: 'acct-blend-cases',
          query: checkedQuery('blend edge'),
          preference: { strategy: 'blend', order: ['tavily', 'exa'] },
          scope: { rootRunId },
          listResults: countingLister,
        }),
      );
    });

  await Effect.runPromise(
    Effect.gen(function* () {
      const junkPrimary = expectOk(yield* runCase('junk_primary', 'run-blend-junk'));
      assert.equal(junkPrimary.provider, 'exa');
      assert.equal(junkPrimary.cached, true);
      assert.equal(junkPrimary.results[0]?.id, 'S1');
      assert.equal(listResultsCalls, 1);

      const junkThenShared = expectOk(yield* runCase('junk_then_shared', 'run-blend-shared'));
      assert.equal(junkThenShared.provider, 'exa');
      assert.equal(junkThenShared.cached, true);
      assert.deepEqual(
        junkThenShared.results.map((r) => ({ id: r.id, url: r.url, title: r.title })),
        [{ id: 'S1', url: 'https://www.example.com/shared', title: 'Exa Shared' }],
      );
      assert.equal(listResultsCalls, 1);

      const uncachedEmpty = expectOk(yield* runCase('uncached_empty', 'run-blend-uncached'));
      assert.equal(uncachedEmpty.provider, 'tavily');
      assert.equal(uncachedEmpty.cached, false);
      assert.equal(listResultsCalls, 1);

      const partial = expectOk(yield* runCase('partial_fail', 'run-blend-partial'));
      assert.equal(partial.provider, 'exa');
      assert.equal(partial.cached, true);

      const failed = expectFailure(yield* runCase('all_fail', 'run-blend-fail'));
      assert.equal(failed._tag, 'SearchProvidersFailedError');
      if (failed._tag === 'SearchProvidersFailedError') {
        assert.equal(failed.strategy, 'blend');
        assert.deepEqual(
          failed.failures.map((f) => f.status),
          ['provider_error', 'no_key'],
        );
      }
    }).pipe(Effect.provide(scenarioLayer)),
  );
});

test('reorders providers and switches strategies on one stable runtime layer without rebuilding, reusing WebSearch source IDs', async () => {
  const webSearch = createWebSearch();
  const listResults = webSearch.listResults.bind(webSearch);
  let layerBuilds = 0;
  const calls: PublicSearchProvider[] = [];

  const providersLayer = Layer.effect(
    SearchProviders,
    Effect.sync(() => {
      layerBuilds += 1;
      return SearchProviders.of({
        authorize: Effect.fn('TestReorder.authorize')(() => Effect.void),
        search: Effect.fn('TestReorder.search')(function* (provider) {
          calls.push(provider);
          const results: ReadonlyArray<ProviderResult> =
            provider === 'tavily'
              ? [
                  { url: 'https://example.com/common', title: 'Common From Tavily' },
                  { url: 'https://example.com/tavily-2', title: 'Tavily Two' },
                ]
              : [
                  {
                    url: 'https://www.example.com/common?utm_medium=cpc',
                    title: 'Common From Exa',
                  },
                  { url: 'https://example.com/exa-2', title: 'Exa Two' },
                ];
          return { status: 'ok', results, cached: false } satisfies ProviderSearchOutcome;
        }),
      });
    }),
  );

  const runtime = ManagedRuntime.make(searchRoutingLayer.pipe(Layer.provide(providersLayer)));

  try {
    const run = (preference: SearchRoutingPreference, rootRunId: string) =>
      runtime.runPromise(
        searchEffect({
          account: 'acct-owner',
          query: checkedQuery('reorder', 2),
          preference,
          scope: { rootRunId },
          listResults,
        }),
      );

    const p1 = expectOkResult(
      await run({ strategy: 'priority', order: ['tavily', 'exa'] }, 'run-shared'),
    );
    const p2 = expectOkResult(
      await run({ strategy: 'priority', order: ['exa', 'tavily'] }, 'run-shared'),
    );
    assert.deepEqual(
      p1.results.map((r) => [r.id, r.title]),
      [
        ['S1', 'Common From Tavily'],
        ['S2', 'Tavily Two'],
      ],
    );
    assert.deepEqual(
      p2.results.map((r) => [r.id, r.title]),
      [
        ['S1', 'Common From Exa'],
        ['S3', 'Exa Two'],
      ],
    );

    const b1 = expectOkResult(await run({ strategy: 'blend', order: ['tavily', 'exa'] }, 'run-b1'));
    const b2 = expectOkResult(await run({ strategy: 'blend', order: ['exa', 'tavily'] }, 'run-b2'));
    assert.equal(b1.results[0]?.title, 'Common From Tavily');
    assert.equal(b2.results[0]?.title, 'Common From Exa');

    assert.equal(layerBuilds, 1);
    assert.deepEqual(calls, ['tavily', 'exa', 'tavily', 'exa', 'exa', 'tavily']);
  } finally {
    await runtime.dispose();
  }
});

test('isolates concurrent accounts sharing one SearchRouting runtime without global credentials', async () => {
  const webSearch = createWebSearch();
  const listResults = webSearch.listResults.bind(webSearch);
  const credentialsByAccount: Readonly<Record<string, ReadonlySet<PublicSearchProvider>>> = {
    'acct-alpha': new Set<PublicSearchProvider>(['tavily']),
    'acct-beta': new Set<PublicSearchProvider>(['exa']),
  };
  const calls: Array<{ readonly account: string; readonly provider: PublicSearchProvider }> = [];
  const makeAccountProvider = (provider: PublicSearchProvider) =>
    Effect.fn(`TestIsolation.${provider}`)(function* (input: ProviderSearchInput) {
      calls.push({ account: input.account, provider });
      if (!credentialsByAccount[input.account]?.has(provider)) {
        return {
          status: 'no_key',
          reason: 'missing',
          message: `no ${provider} key`,
        } satisfies ProviderSearchOutcome;
      }
      return {
        status: 'ok',
        cached: false,
        results: [
          { url: `https://example.com/${input.account}/${provider}`, title: input.account },
        ],
      } satisfies ProviderSearchOutcome;
    });

  const runtime = ManagedRuntime.make(
    routingLayer({
      providers: {
        tavily: makeAccountProvider('tavily'),
        exa: makeAccountProvider('exa'),
      },
    }),
  );

  try {
    const [alphaRaw, betaRaw] = await runtime.runPromise(
      Effect.all(
        [
          searchEffect({
            account: 'acct-alpha',
            query: checkedQuery('topic'),
            preference: { strategy: 'priority', order: ['tavily', 'exa'] },
            scope: { rootRunId: 'run-alpha' },
            listResults,
          }),
          searchEffect({
            account: 'acct-beta',
            query: checkedQuery('topic'),
            preference: { strategy: 'priority', order: ['tavily', 'exa'] },
            scope: { rootRunId: 'run-beta' },
            listResults,
          }),
        ],
        { concurrency: 'unbounded' },
      ),
    );
    const alpha = expectOkResult(alphaRaw);
    const beta = expectOkResult(betaRaw);
    assert.equal(alpha.provider, 'tavily');
    assert.equal(beta.provider, 'exa');
    assert.equal(alpha.results[0]?.id, 'S1');
    assert.equal(beta.results[0]?.id, 'S1');
    assert.equal(
      calls.some((c) => c.account === 'acct-alpha' && c.provider === 'exa'),
      false,
    );
  } finally {
    await runtime.dispose();
  }
});

test('policy denial and hard budget denial propagate immediately and never issue follow-up paid requests', async () => {
  const webSearch = createWebSearch();
  const listResults = webSearch.listResults.bind(webSearch);
  const calls: PublicSearchProvider[] = [];
  let preflightDenial: SearchDeniedError | null = null;
  let tavilyDenial: SearchDeniedError | null = null;
  const strategies: ReadonlyArray<'priority' | 'blend'> = ['priority', 'blend'];

  const layer = routingLayer({
    authorize: Effect.fn('TestDenial.authorize')(function* () {
      if (preflightDenial) return yield* preflightDenial;
    }),
    providers: {
      tavily: Effect.fn('TestDenial.tavily')(function* () {
        calls.push('tavily');
        if (tavilyDenial) return yield* tavilyDenial;
        return {
          status: 'ok',
          cached: false,
          results: [{ url: 'https://example.com/t', title: 'T' }],
        } satisfies ProviderSearchOutcome;
      }),
      exa: Effect.fn('TestDenial.exa')(function* () {
        calls.push('exa');
        return {
          status: 'ok',
          cached: false,
          results: [{ url: 'https://example.com/e', title: 'E' }],
        } satisfies ProviderSearchOutcome;
      }),
    },
  });

  await Effect.runPromise(
    Effect.gen(function* () {
      const allReasons: ReadonlyArray<'policy' | 'budget' | 'overall'> = [
        'policy',
        'budget',
        'overall',
      ];
      for (const reason of allReasons) {
        preflightDenial = new SearchDeniedError({ reason, message: `denied: ${reason}` });
        for (const strategy of strategies) {
          const exit = yield* Effect.exit(
            searchEffect({
              account: 'acct-stop',
              query: checkedQuery('blocked'),
              preference: { strategy, order: ['tavily', 'exa'] },
              listResults,
            }),
          );
          const err = expectFailure(exit);
          assert.equal(err._tag, 'SearchDeniedError');
          if (err._tag === 'SearchDeniedError') assert.equal(err.reason, reason);
        }
      }
      assert.equal(calls.length, 0);

      preflightDenial = null;
      const providerReasons: ReadonlyArray<'policy' | 'budget'> = ['policy', 'budget'];
      for (const reason of providerReasons) {
        calls.length = 0;
        tavilyDenial = new SearchDeniedError({
          reason,
          provider: 'tavily',
          message: `tavily ${reason} denied`,
        });
        const exit = yield* Effect.exit(
          searchEffect({
            account: 'acct-stop',
            query: checkedQuery('priority stop'),
            preference: { strategy: 'priority', order: ['tavily', 'exa'] },
            listResults,
          }),
        );
        assert.equal(expectFailure(exit)._tag, 'SearchDeniedError');
        assert.deepEqual(calls, ['tavily']);
      }
    }).pipe(Effect.provide(layer)),
  );

  await Effect.runPromise(
    Effect.gen(function* () {
      const exaStarted = yield* Deferred.make<void>();
      const releaseTavily = yield* Deferred.make<void>();
      const exaInterrupted = yield* Ref.make(false);

      const blendLayer = routingLayer({
        providers: {
          tavily: Effect.fn('TestDenialBlend.tavily')(function* () {
            yield* Deferred.await(releaseTavily);
            return yield* new SearchDeniedError({
              reason: 'budget',
              provider: 'tavily',
              message: 'Budget cap reached.',
            });
          }),
          exa: Effect.fn('TestDenialBlend.exa')(() =>
            hangUntilInterrupted(exaStarted, exaInterrupted),
          ),
        },
      });

      yield* Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          searchEffect({
            account: 'acct-blend-stop',
            query: checkedQuery('blend hard stop'),
            preference: { strategy: 'blend', order: ['tavily', 'exa'] },
            listResults,
          }),
        );
        yield* Deferred.await(exaStarted);
        yield* Deferred.succeed(releaseTavily, undefined);
        const exit = yield* Fiber.await(fiber);
        assert.equal(expectFailure(exit)._tag, 'SearchDeniedError');
        assert.equal(yield* Ref.get(exaInterrupted), true);
      }).pipe(Effect.provide(blendLayer));
    }),
  );
});

test('scope.signal cancellation interrupts authorize, priority, and blend mid-flight without runPromise signal and cleans up listeners', async () => {
  const webSearch = createWebSearch();
  const listResults = webSearch.listResults.bind(webSearch);
  const preAborted = new AbortController();
  preAborted.abort();
  const authController = new AbortController();
  const priorityController = new AbortController();
  const blendController = new AbortController();
  const cleanupController = new AbortController();

  const recordHit = (flag: Ref.Ref<boolean>) =>
    Effect.fn('TestCancel.hit')(() =>
      Ref.set(flag, true).pipe(
        Effect.as({ status: 'ok', results: [], cached: false } satisfies ProviderSearchOutcome),
      ),
    );
  const scopedSearch = (
    signal: AbortSignal,
    strategy: 'priority' | 'blend',
    config: SearchProvidersConfig,
  ) =>
    searchEffect({
      account: 'acct-cancel',
      query: checkedQuery('scope cancel'),
      preference: { strategy, order: ['tavily', 'exa'] },
      scope: { signal },
      listResults,
    }).pipe(Effect.provide(routingLayer(config)));

  await Effect.runPromise(
    Effect.gen(function* () {
      const preCalled = yield* Ref.make(false);
      const preExit = yield* Effect.exit(
        scopedSearch(preAborted.signal, 'blend', {
          providers: { tavily: recordHit(preCalled), exa: recordHit(preCalled) },
        }),
      );
      expectInterrupted(preExit);
      assert.equal(yield* Ref.get(preCalled), false);

      const authStarted = yield* Deferred.make<void>();
      const authInterrupted = yield* Ref.make(false);
      const providerAfterAuthAbort = yield* Ref.make(false);
      const authFiber = yield* Effect.forkChild(
        scopedSearch(authController.signal, 'priority', {
          authorize: Effect.fn('TestCancel.authorize')(() =>
            hangUntilInterrupted(authStarted, authInterrupted),
          ),
          providers: {
            tavily: recordHit(providerAfterAuthAbort),
            exa: recordHit(providerAfterAuthAbort),
          },
        }),
      );
      yield* Deferred.await(authStarted);
      authController.abort();
      expectInterrupted(yield* Fiber.await(authFiber));
      assert.equal(yield* Ref.get(authInterrupted), true);
      assert.equal(yield* Ref.get(providerAfterAuthAbort), false);

      const tavilyStarted = yield* Deferred.make<void>();
      const tavilyInterrupted = yield* Ref.make(false);
      const exaAfterCancel = yield* Ref.make(false);
      const priorityFiber = yield* Effect.forkChild(
        scopedSearch(priorityController.signal, 'priority', {
          providers: {
            tavily: Effect.fn('TestCancel.priorityTavily')(() =>
              hangUntilInterrupted(tavilyStarted, tavilyInterrupted),
            ),
            exa: recordHit(exaAfterCancel),
          },
        }),
      );
      yield* Deferred.await(tavilyStarted);
      priorityController.abort();
      expectInterrupted(yield* Fiber.await(priorityFiber));
      assert.equal(yield* Ref.get(tavilyInterrupted), true);
      assert.equal(yield* Ref.get(exaAfterCancel), false);

      const blendTavilyStarted = yield* Deferred.make<void>();
      const blendExaStarted = yield* Deferred.make<void>();
      const blendTavilyInterrupted = yield* Ref.make(false);
      const blendExaInterrupted = yield* Ref.make(false);
      const blendFiber = yield* Effect.forkChild(
        scopedSearch(blendController.signal, 'blend', {
          providers: {
            tavily: Effect.fn('TestCancel.blendTavily')(() =>
              hangUntilInterrupted(blendTavilyStarted, blendTavilyInterrupted),
            ),
            exa: Effect.fn('TestCancel.blendExa')(() =>
              hangUntilInterrupted(blendExaStarted, blendExaInterrupted),
            ),
          },
        }),
      );
      yield* Deferred.await(blendTavilyStarted);
      yield* Deferred.await(blendExaStarted);
      blendController.abort();
      expectInterrupted(yield* Fiber.await(blendFiber));
      assert.equal(yield* Ref.get(blendTavilyInterrupted), true);
      assert.equal(yield* Ref.get(blendExaInterrupted), true);

      const okResult = yield* scopedSearch(cleanupController.signal, 'priority', {
        providers: {
          tavily: Effect.fn('TestCancel.cleanupTavily')(() =>
            Effect.succeed({
              status: 'ok',
              cached: true,
              results: [{ url: 'https://example.com/ok', title: 'OK' }],
            } satisfies ProviderSearchOutcome),
          ),
          exa: Effect.fn('TestCancel.cleanupExa')(() =>
            Effect.succeed({ status: 'ok', cached: true, results: [] }),
          ),
        },
      });
      assert.equal(okResult.status, 'ok');
      assert.equal(getEventListeners(cleanupController.signal, 'abort').length, 0);
    }),
  );
});
