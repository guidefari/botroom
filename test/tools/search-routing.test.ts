import test from 'node:test';
import assert from 'node:assert/strict';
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
  RoutedSearchResult,
  SearchProvidersConfig,
  SearchRoutingError,
} from '../../server/tools/search-routing.ts';

const TEST_SECRET = 'test-secret-that-is-long-enough-1234';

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

test('rejects invalid preferences and blank accounts before calling authorize or providers', async () => {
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
  const runtime = ManagedRuntime.make(
    routingLayer({
      authorize: () =>
        Effect.sync(() => {
          authorizeCalls += 1;
        }),
      providers: {
        tavily: () =>
          Effect.sync(() => {
            calls.push('tavily');
            return { status: 'ok', results: [], cached: false };
          }),
        exa: () =>
          Effect.sync(() => {
            calls.push('exa');
            return { status: 'ok', results: [], cached: false };
          }),
      },
    }),
  );

  try {
    for (const bad of [
      {
        account: 'acct-1',
        preference: {
          strategy: 'priority',
          order: ['tavily', 'tavily'],
        } satisfies SearchRoutingPreference,
      },
      {
        account: 'acct-1',
        preference: { strategy: 'blend', order: [] } satisfies SearchRoutingPreference,
      },
      {
        account: '   ',
        preference: { strategy: 'priority', order: ['tavily'] } satisfies SearchRoutingPreference,
      },
    ]) {
      const exit = await runtime.runPromiseExit(
        Effect.gen(function* () {
          const routing = yield* SearchRouting;
          return yield* routing.search({
            account: bad.account,
            query: checkedQuery('effect v4'),
            preference: bad.preference,
            listResults,
          });
        }),
      );
      assert.equal(expectFailure(exit)._tag, 'SchemaError');
    }
    assert.equal(authorizeCalls, 0);
    assert.equal(calls.length, 0);
  } finally {
    await runtime.dispose();
  }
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
    Effect.fn(`TestProvider.${provider}`)(function* (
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

  const runtime = ManagedRuntime.make(
    routingLayer({ providers: { tavily: makeOp('tavily'), exa: makeOp('exa') } }),
  );

  try {
    const runPriority = (query: string, rootRunId: string) =>
      runtime.runPromiseExit(
        Effect.gen(function* () {
          const routing = yield* SearchRouting;
          return yield* routing.search({
            account: 'acct-a',
            query: checkedQuery(query),
            preference: { strategy: 'priority', order: ['tavily', 'exa'] },
            scope: { rootRunId },
            listResults,
          });
        }),
      );

    const first = expectSuccess(await runPriority('primary wins', 'run-p1'));
    assert.equal(first.status, 'ok');
    if (first.status !== 'ok') throw new Error('Expected ok');
    assert.equal(first.provider, 'tavily');
    assert.deepEqual(first.tried, ['tavily']);
    assert.equal(first.cached, true);
    assert.equal(first.results[0]?.id, 'S1');
    assert.deepEqual(calls, ['tavily']);

    calls.length = 0;
    modeByProvider.tavily = 'junk';
    modeByProvider.exa = 'ok';
    const junkFallback = expectSuccess(await runPriority('junk primary', 'run-junk'));
    assert.equal(junkFallback.status, 'ok');
    if (junkFallback.status !== 'ok') throw new Error('Expected ok');
    assert.equal(junkFallback.provider, 'exa');
    assert.deepEqual(junkFallback.tried, ['tavily', 'exa']);
    assert.equal(junkFallback.results[0]?.id, 'S1');
    assert.equal(junkFallback.results[0]?.url, 'https://example.com/exa/item');

    modeByProvider.tavily = 'junk';
    modeByProvider.exa = 'no_key';
    const emptyPreserved = expectSuccess(await runPriority('empty primary', 'run-empty'));
    assert.equal(emptyPreserved.status, 'no_results');
    assert.equal(emptyPreserved.provider, 'tavily');
    assert.equal(emptyPreserved.cached, true);
    assert.deepEqual(emptyPreserved.tried, ['tavily', 'exa']);

    modeByProvider.tavily = 'error';
    modeByProvider.exa = 'no_key';
    const failed = expectFailure(await runPriority('all failed', 'run-fail'));
    assert.equal(failed._tag, 'SearchProvidersFailedError');
    if (failed._tag === 'SearchProvidersFailedError') {
      assert.equal(failed.strategy, 'priority');
      assert.deepEqual(
        failed.failures.map((f) => f.status),
        ['provider_error', 'no_key'],
      );
    }
  } finally {
    await runtime.dispose();
  }
});

test('blend strategy runs concurrently, merges in preference order via WebSearch.listResults, and degrades on partial failure', async () => {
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
          tavily: () =>
            Effect.gen(function* () {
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
              };
            }),
          exa: () =>
            Effect.gen(function* () {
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
              };
            }),
        },
      });

      yield* Effect.gen(function* () {
        const routing = yield* SearchRouting;
        const fiber = yield* Effect.forkChild(
          routing.search({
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
        const result = yield* Fiber.join(fiber);

        assert.deepEqual(yield* Ref.get(completions), ['exa', 'tavily']);
        assert.equal(result.status, 'ok');
        if (result.status !== 'ok') throw new Error('Expected ok');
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

  let exaShouldFail = false;
  const partialRuntime = ManagedRuntime.make(
    routingLayer({
      providers: {
        tavily: () =>
          Effect.succeed({ status: 'provider_error', retryable: true, message: 'tavily 429' }),
        exa: () =>
          Effect.succeed(
            exaShouldFail
              ? { status: 'no_key', reason: 'rejected', message: 'exa 401' }
              : {
                  status: 'ok',
                  cached: true,
                  results: [{ url: 'https://example.com/exa-survives', title: 'Exa Survives' }],
                },
          ),
      },
    }),
  );
  try {
    const runBlend = (rootRunId: string) =>
      partialRuntime.runPromiseExit(
        Effect.gen(function* () {
          const routing = yield* SearchRouting;
          return yield* routing.search({
            account: 'acct-blend-partial',
            query: checkedQuery('partial blend'),
            preference: { strategy: 'blend', order: ['tavily', 'exa'] },
            scope: { rootRunId },
            listResults,
          });
        }),
      );

    const partial = expectSuccess(await runBlend('run-blend-partial'));
    assert.equal(partial.status, 'ok');
    if (partial.status !== 'ok') throw new Error('Expected ok');
    assert.equal(partial.provider, 'exa');
    assert.equal(partial.cached, true);
    assert.equal(partial.results[0]?.id, 'S1');

    exaShouldFail = true;
    const failed = expectFailure(await runBlend('run-blend-fail'));
    assert.equal(failed._tag, 'SearchProvidersFailedError');
    if (failed._tag === 'SearchProvidersFailedError') {
      assert.equal(failed.strategy, 'blend');
      assert.deepEqual(
        failed.failures.map((f) => f.status),
        ['provider_error', 'no_key'],
      );
    }
  } finally {
    await partialRuntime.dispose();
  }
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
        authorize: () => Effect.void,
        search: (provider) =>
          Effect.sync(() => {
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
            return { status: 'ok', results, cached: false };
          }),
      });
    }),
  );

  const runtime = ManagedRuntime.make(searchRoutingLayer.pipe(Layer.provide(providersLayer)));

  try {
    const run = (preference: SearchRoutingPreference, rootRunId: string) =>
      runtime.runPromise(
        Effect.gen(function* () {
          const routing = yield* SearchRouting;
          return yield* routing.search({
            account: 'acct-owner',
            query: checkedQuery('reorder', 2),
            preference,
            scope: { rootRunId },
            listResults,
          });
        }),
      );

    const p1 = await run({ strategy: 'priority', order: ['tavily', 'exa'] }, 'run-shared');
    const p2 = await run({ strategy: 'priority', order: ['exa', 'tavily'] }, 'run-shared');
    assert.equal(p1.status, 'ok');
    assert.equal(p2.status, 'ok');
    if (p1.status !== 'ok' || p2.status !== 'ok') throw new Error('Expected ok');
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

    const b1 = await run({ strategy: 'blend', order: ['tavily', 'exa'] }, 'run-b1');
    const b2 = await run({ strategy: 'blend', order: ['exa', 'tavily'] }, 'run-b2');
    assert.equal(b1.status, 'ok');
    assert.equal(b2.status, 'ok');
    if (b1.status !== 'ok' || b2.status !== 'ok') throw new Error('Expected ok');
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

  const runtime = ManagedRuntime.make(
    routingLayer({
      providers: {
        tavily: (input) =>
          Effect.sync(() => {
            calls.push({ account: input.account, provider: 'tavily' });
            if (!credentialsByAccount[input.account]?.has('tavily')) {
              return { status: 'no_key', reason: 'missing', message: 'no tavily key' };
            }
            return {
              status: 'ok',
              cached: false,
              results: [{ url: `https://example.com/${input.account}/t`, title: input.account }],
            };
          }),
        exa: (input) =>
          Effect.sync(() => {
            calls.push({ account: input.account, provider: 'exa' });
            if (!credentialsByAccount[input.account]?.has('exa')) {
              return { status: 'no_key', reason: 'missing', message: 'no exa key' };
            }
            return {
              status: 'ok',
              cached: false,
              results: [{ url: `https://example.com/${input.account}/e`, title: input.account }],
            };
          }),
      },
    }),
  );

  try {
    const [alpha, beta] = await runtime.runPromise(
      Effect.all(
        [
          Effect.gen(function* () {
            const routing = yield* SearchRouting;
            return yield* routing.search({
              account: 'acct-alpha',
              query: checkedQuery('topic'),
              preference: { strategy: 'priority', order: ['tavily', 'exa'] },
              scope: { rootRunId: 'run-alpha' },
              listResults,
            });
          }),
          Effect.gen(function* () {
            const routing = yield* SearchRouting;
            return yield* routing.search({
              account: 'acct-beta',
              query: checkedQuery('topic'),
              preference: { strategy: 'priority', order: ['tavily', 'exa'] },
              scope: { rootRunId: 'run-beta' },
              listResults,
            });
          }),
        ],
        { concurrency: 'unbounded' },
      ),
    );
    assert.equal(alpha.status, 'ok');
    assert.equal(beta.status, 'ok');
    if (alpha.status !== 'ok' || beta.status !== 'ok') throw new Error('Expected ok');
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

  const runtime = ManagedRuntime.make(
    routingLayer({
      authorize: () => (preflightDenial ? Effect.fail(preflightDenial) : Effect.void),
      providers: {
        tavily: () =>
          Effect.gen(function* () {
            calls.push('tavily');
            if (tavilyDenial) return yield* Effect.fail(tavilyDenial);
            return {
              status: 'ok',
              cached: false,
              results: [{ url: 'https://example.com/t', title: 'T' }],
            };
          }),
        exa: () =>
          Effect.sync(() => {
            calls.push('exa');
            return {
              status: 'ok',
              cached: false,
              results: [{ url: 'https://example.com/e', title: 'E' }],
            };
          }),
      },
    }),
  );

  try {
    const allReasons: ReadonlyArray<'policy' | 'budget' | 'overall'> = [
      'policy',
      'budget',
      'overall',
    ];
    for (const reason of allReasons) {
      preflightDenial = new SearchDeniedError({ reason, message: `denied: ${reason}` });
      for (const strategy of strategies) {
        const exit = await runtime.runPromiseExit(
          Effect.gen(function* () {
            const routing = yield* SearchRouting;
            return yield* routing.search({
              account: 'acct-stop',
              query: checkedQuery('blocked'),
              preference: { strategy, order: ['tavily', 'exa'] },
              listResults,
            });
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
      const exit = await runtime.runPromiseExit(
        Effect.gen(function* () {
          const routing = yield* SearchRouting;
          return yield* routing.search({
            account: 'acct-stop',
            query: checkedQuery('priority stop'),
            preference: { strategy: 'priority', order: ['tavily', 'exa'] },
            listResults,
          });
        }),
      );
      assert.equal(expectFailure(exit)._tag, 'SearchDeniedError');
      assert.deepEqual(calls, ['tavily']);
    }
  } finally {
    await runtime.dispose();
  }

  await Effect.runPromise(
    Effect.gen(function* () {
      const exaStarted = yield* Deferred.make<void>();
      const releaseTavily = yield* Deferred.make<void>();
      const exaInterrupted = yield* Ref.make(false);

      const layer = routingLayer({
        providers: {
          tavily: () =>
            Effect.gen(function* () {
              yield* Deferred.await(releaseTavily);
              return yield* new SearchDeniedError({
                reason: 'budget',
                provider: 'tavily',
                message: 'Budget cap reached.',
              });
            }),
          exa: () =>
            Deferred.succeed(exaStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Ref.set(exaInterrupted, true)),
            ),
        },
      });

      yield* Effect.gen(function* () {
        const routing = yield* SearchRouting;
        const fiber = yield* Effect.forkChild(
          routing.search({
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
      }).pipe(Effect.provide(layer));
    }),
  );
});

test('cancellation via pre-aborted scope signal or native Effect signal interrupts in-flight work in priority and blend', async () => {
  const webSearch = createWebSearch();
  const listResults = webSearch.listResults.bind(webSearch);
  const calls: PublicSearchProvider[] = [];
  const preAborted = new AbortController();
  preAborted.abort();

  const preRuntime = ManagedRuntime.make(
    routingLayer({
      providers: {
        tavily: () =>
          Effect.sync(() => {
            calls.push('tavily');
            return { status: 'ok', results: [], cached: false };
          }),
        exa: () =>
          Effect.sync(() => {
            calls.push('exa');
            return { status: 'ok', results: [], cached: false };
          }),
      },
    }),
  );
  try {
    const preExit = await preRuntime.runPromiseExit(
      Effect.gen(function* () {
        const routing = yield* SearchRouting;
        return yield* routing.search({
          account: 'acct-cancel',
          query: checkedQuery('already aborted'),
          preference: { strategy: 'blend', order: ['tavily', 'exa'] },
          scope: { signal: preAborted.signal },
          listResults,
        });
      }),
    );
    assert.equal(Exit.isFailure(preExit), true);
    if (Exit.isFailure(preExit)) assert.equal(Cause.hasInterrupts(preExit.cause), true);
    assert.equal(calls.length, 0);
  } finally {
    await preRuntime.dispose();
  }

  const priorityController = new AbortController();
  const tavilyStarted = await Effect.runPromise(Deferred.make<void>());
  let tavilyInterrupted = false;
  let exaStartedAfterCancel = false;
  const priorityRuntime = ManagedRuntime.make(
    routingLayer({
      providers: {
        tavily: () =>
          Deferred.succeed(tavilyStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                tavilyInterrupted = true;
              }),
            ),
          ),
        exa: () =>
          Effect.sync(() => {
            exaStartedAfterCancel = true;
            return { status: 'ok', results: [], cached: false };
          }),
      },
    }),
  );
  try {
    const pending = priorityRuntime.runPromiseExit(
      Effect.gen(function* () {
        const routing = yield* SearchRouting;
        return yield* routing.search({
          account: 'acct-cancel',
          query: checkedQuery('mid-flight priority abort'),
          preference: { strategy: 'priority', order: ['tavily', 'exa'] },
          scope: { signal: priorityController.signal },
          listResults,
        });
      }),
      { signal: priorityController.signal },
    );
    await Effect.runPromise(Deferred.await(tavilyStarted));
    priorityController.abort();
    const exit = await pending;
    assert.equal(Exit.isFailure(exit), true);
    if (Exit.isFailure(exit)) assert.equal(Cause.hasInterrupts(exit.cause), true);
    assert.equal(tavilyInterrupted, true);
    assert.equal(exaStartedAfterCancel, false);
  } finally {
    await priorityRuntime.dispose();
  }

  const blendController = new AbortController();
  const blendTavilyStarted = await Effect.runPromise(Deferred.make<void>());
  const blendExaStarted = await Effect.runPromise(Deferred.make<void>());
  let blendTavilyInterrupted = false;
  let blendExaInterrupted = false;
  const blendRuntime = ManagedRuntime.make(
    routingLayer({
      providers: {
        tavily: () =>
          Deferred.succeed(blendTavilyStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                blendTavilyInterrupted = true;
              }),
            ),
          ),
        exa: () =>
          Deferred.succeed(blendExaStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                blendExaInterrupted = true;
              }),
            ),
          ),
      },
    }),
  );
  try {
    const pending = blendRuntime.runPromiseExit(
      Effect.gen(function* () {
        const routing = yield* SearchRouting;
        return yield* routing.search({
          account: 'acct-cancel',
          query: checkedQuery('mid-flight blend abort'),
          preference: { strategy: 'blend', order: ['tavily', 'exa'] },
          scope: { signal: blendController.signal },
          listResults,
        });
      }),
      { signal: blendController.signal },
    );
    await Effect.runPromise(
      Effect.all([Deferred.await(blendTavilyStarted), Deferred.await(blendExaStarted)]),
    );
    blendController.abort();
    const exit = await pending;
    assert.equal(Exit.isFailure(exit), true);
    if (Exit.isFailure(exit)) assert.equal(Cause.hasInterrupts(exit.cause), true);
    assert.equal(blendTavilyInterrupted, true);
    assert.equal(blendExaInterrupted, true);
  } finally {
    await blendRuntime.dispose();
  }
});
