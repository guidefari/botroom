import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Cause, Effect, Exit, Match, Redacted } from 'effect';
import { ProviderKeys } from '../../server/vault/provider-keys.ts';
import { Credentials } from '../../server/vault/credentials.ts';
import { Costs } from '../../server/spend/costs.ts';
import { CostBudgets } from '../../server/spend/cost-budgets.ts';
import { UNKNOWN_SPEND } from '../../server/spend/personal-spend-holds.ts';
import type { SpendHoldHandle } from '../../server/spend/personal-spend-holds.ts';
import { EXA_SEARCH } from '../../server/tools/exa-search.ts';
import { ExaProvider } from '../../server/tools/exa-provider.ts';
import type { ExaProviderError } from '../../server/tools/exa-provider.ts';
import { WebSearch, checkArgs } from '../../server/tools/web-search.ts';
import type {
  MeteredProviderCallOutcome,
  MeteredProviderSpec,
} from '../../server/tools/web-search.ts';
import type { CheckedQuery, SearchScope } from '../../server/tools/web-search-query.ts';

const SECRET = 'test-secret-that-is-long-enough-1234';
const TAVILY_KEY = 'tvly-dev-fixtureKey0123456789';
const TAVILY_KEY_2 = 'tvly-dev-rotatedKey9876543210';
const EXA_KEY = 'exa-dev-fixtureKey0123456789';
const EXA_KEY_2 = 'exa-dev-rotatedKey9876543210';
const MONTH = Date.UTC(2026, 10, 1);
const NOW = Date.UTC(2026, 10, 4, 12);
const ALLOWED_SCOPE: SearchScope = {
  authorizeProvider: () => true,
  recordProviderUse: () => true,
};

const EXA_SPEC: MeteredProviderSpec = {
  id: EXA_SEARCH,
  label: 'Exa',
  microsPerQuery: 7_000,
  costQuantity: { searches: 1 },
  costMeta: { mode: 'auto' },
};

type RecordedCall = {
  readonly url: string;
  readonly auth: string | null;
  readonly apiKey: string | null;
};

function createGate() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function checkedQuery(query: string, maxResults = 5): CheckedQuery {
  const checked = checkArgs({ query, max_results: maxResults });
  if ('problem' in checked) throw new Error(checked.problem);
  return checked;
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

function runExaAttempt(search: WebSearch, checked: CheckedQuery, signal?: AbortSignal) {
  const provider = ExaProvider.make({ now: () => NOW });
  return async (key: string, hold: SpendHoldHandle): Promise<MeteredProviderCallOutcome> => {
    const exit = await Effect.runPromiseExit(
      provider.search({
        apiKey: Redacted.make(key),
        query: checked,
        ...(signal ? { signal } : {}),
        fetch: hold.fetch(search.fetchImpl),
      }),
    );
    if (Exit.isSuccess(exit)) return { results: exit.value };
    if (Cause.hasInterruptsOnly(exit.cause)) {
      signal?.throwIfAborted();
      throw new Error('Exa request interrupted');
    }
    const failure = Cause.findErrorOption(exit.cause);
    if (failure._tag === 'Some') return mapExaError(failure.value);
    throw new Error(Cause.pretty(exit.cause));
  };
}

function queryExa(
  search: WebSearch,
  account: string,
  checked: CheckedQuery,
  scope: SearchScope = {},
) {
  return search.queryProvider(
    account,
    EXA_SPEC,
    checked,
    runExaAttempt(search, checked, scope.signal),
    scope,
  );
}

function createHarness(
  handler: (url: string, init: RequestInit | undefined) => Promise<Response> | Response,
) {
  const now = () => NOW;
  const db = new DatabaseSync(':memory:');
  const keys = new ProviderKeys(db, SECRET, { now });
  const credentials = new Credentials({ db, keys });
  const costs = new Costs(db, { now });
  const budgets = new CostBudgets(db, { now, costs, periodStart: () => MONTH });
  const calls: RecordedCall[] = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      auth: headers.get('authorization'),
      apiKey: headers.get('x-api-key'),
    });
    return handler(url, init);
  };
  const search = new WebSearch({
    keys,
    credentials,
    costs,
    budgets,
    periodStart: () => MONTH,
    now,
    fetch: fetchImpl,
  });
  return {
    keys,
    credentials,
    costs,
    budgets,
    calls,
    search,
    events: (account: string) => costs.events({ account, from: MONTH, to: NOW + 1 }),
  };
}

function tavilyResponse(url: string, title: string) {
  return Response.json({
    results: [
      {
        url,
        title,
        content: `Snippet for ${title}`,
        published_date: '2026-10-01',
      },
    ],
  });
}

function exaResponse(url: string, title: string) {
  return Response.json({
    results: [
      {
        url,
        title,
        publishedDate: '2026-10-02T00:00:00.000Z',
        highlights: [`Highlight for ${title}`],
      },
    ],
  });
}

test('metered fake Exa boundary bills under resource exa, caches repeats, and keeps listResults IDs intact', async () => {
  const h = createHarness(() => exaResponse('https://docs.example.test/exa', 'Exa result'));
  h.keys.set('owner', EXA_SEARCH, EXA_KEY);

  const scope = { runId: 'run-1', rootRunId: 'root-1', botId: 'bot-1', chatId: 'chat-1' };
  const first = await queryExa(h.search, 'owner', checkedQuery('Private Exa Query'), scope);
  assert.equal(first.status, 'ok');
  if (first.status !== 'ok') return;
  assert.equal(first.cached, false);
  assert.equal(first.results.length, 1);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]?.apiKey, EXA_KEY);
  assert.equal(h.search.reserved.get('owner'), undefined);
  assert.deepEqual(h.search.holds.unknown('owner'), []);

  const rows = h.events('owner');
  assert.equal(rows.length, 1);
  assert.deepEqual(
    {
      source: rows[0]?.source,
      kind: rows[0]?.kind,
      resource: rows[0]?.resource,
      pricing: rows[0]?.pricing,
      amountMicros: rows[0]?.amountMicros,
      quantity: rows[0]?.quantity,
      meta: rows[0]?.meta,
      runId: rows[0]?.runId,
      botId: rows[0]?.botId,
      chatId: rows[0]?.chatId,
    },
    {
      source: 'web_search',
      kind: 'search',
      resource: 'exa',
      pricing: 'metered',
      amountMicros: 7_000,
      quantity: { searches: 1 },
      meta: { mode: 'auto' },
      runId: 'run-1',
      botId: 'bot-1',
      chatId: 'chat-1',
    },
  );
  const serializedRow = JSON.stringify(rows[0]);
  assert.equal(serializedRow.includes('Private'), false);
  assert.equal(serializedRow.includes(EXA_KEY), false);

  const listed = h.search.listResults(first.results, 'root-1', 5);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.id, 'S1');
  assert.equal(listed[0]?.url, 'https://docs.example.test/exa');

  const second = await queryExa(h.search, 'owner', checkedQuery('private   exa query'), scope);
  assert.equal(second.status, 'ok');
  if (second.status !== 'ok') return;
  assert.equal(second.cached, true);
  assert.equal(h.calls.length, 1);
  assert.equal(h.events('owner').length, 1);
});

test('unknown holds attribute to exa on post-dispatch error, abort, and ledger failure, while pre-dispatch failures release cleanly', async () => {
  const started = createGate();
  const releaseFetch = createGate();
  let mode: 'http502' | 'hang' | 'ok' = 'http502';
  const h = createHarness(async (_url, init) => {
    if (mode === 'http502') return new Response('{}', { status: 502 });
    if (mode === 'hang') {
      started.resolve();
      await releaseFetch.promise;
      init?.signal?.throwIfAborted();
      return exaResponse('https://late.example.test', 'Late');
    }
    return exaResponse('https://ledger.example.test', 'Ledger fail');
  });

  h.keys.set('owner', EXA_SEARCH, '   ');
  const emptyRejected = await queryExa(h.search, 'owner', checkedQuery('blank key'));
  assert.equal(emptyRejected.status, 'no_key');
  assert.equal(h.calls.length, 0);
  assert.equal(h.search.reserved.get('owner'), undefined);
  assert.deepEqual(h.search.holds.unknown('owner'), []);

  h.keys.set('owner', EXA_SEARCH, EXA_KEY);
  const preAbort = new AbortController();
  preAbort.abort(new DOMException('Cancelled before dispatch', 'AbortError'));
  await assert.rejects(
    queryExa(h.search, 'owner', checkedQuery('pre aborted'), { signal: preAbort.signal }),
    (error) => error === preAbort.signal.reason,
  );
  assert.equal(h.calls.length, 0);
  assert.equal(h.search.reserved.get('owner'), undefined);
  assert.deepEqual(h.search.holds.unknown('owner'), []);

  const failed = await queryExa(h.search, 'owner', checkedQuery('upstream 502'));
  assert.equal(failed.status, 'provider_error');
  assert.equal(h.calls.length, 1);
  assert.equal(h.events('owner').length, 0);
  assert.equal(h.search.reserved.get('owner'), 7_000);
  const afterHttpError = h.search.holds.unknown('owner');
  assert.equal(afterHttpError.length, 1);
  assert.equal(afterHttpError[0]?.resource, 'exa');
  assert.equal(afterHttpError[0]?.amountMicros, 7_000);
  assert.equal(h.budgets.unknownHolds('owner')[0]?.resource, 'exa');

  mode = 'hang';
  const abortMidFlight = new AbortController();
  const pending = queryExa(h.search, 'owner', checkedQuery('mid flight abort'), {
    signal: abortMidFlight.signal,
  });
  await started.promise;
  abortMidFlight.abort(new DOMException('Stopped', 'AbortError'));
  releaseFetch.resolve();
  await assert.rejects(pending, (error) => error === abortMidFlight.signal.reason);
  assert.equal(h.search.holds.unknown('owner').length, 2);
  assert.equal(h.search.holds.unknown('owner')[1]?.resource, 'exa');
  assert.equal(h.search.reserved.get('owner'), 14_000);

  mode = 'ok';
  h.costs.record = () => {
    throw new Error('Synthetic ledger failure');
  };
  const ledgerFail = await queryExa(h.search, 'owner', checkedQuery('ledger fails'));
  assert.equal(ledgerFail.status, 'ok');
  const unknownAfterLedger = h.search.holds.unknown('owner');
  assert.equal(unknownAfterLedger.length, 3);
  assert.equal(unknownAfterLedger[2]?.resource, 'exa');
  assert.match(unknownAfterLedger[2]?.reason ?? '', /Usage could not be saved/);
  assert.equal(h.search.reserved.get('owner'), 21_000);
});

test('shared web_search cap and overall limit prevent concurrent Tavily and Exa overshoot', async () => {
  const tavilyStarted = createGate();
  const releaseTavily = createGate();
  const h = createHarness(async (url) => {
    if (url.includes('tavily.com')) {
      tavilyStarted.resolve();
      await releaseTavily.promise;
      return tavilyResponse('https://tavily.example.test/one', 'Tavily One');
    }
    return exaResponse('https://exa.example.test/one', 'Exa One');
  });
  h.keys.set('owner', 'tavily', TAVILY_KEY);
  h.keys.set('owner', EXA_SEARCH, EXA_KEY);
  h.budgets.setCap('owner', 'web_search', 0.01);

  const tavilyPromise = h.search.search(
    'owner',
    { query: 'blend query' },
    { ...ALLOWED_SCOPE, runId: 'r1' },
  );
  await tavilyStarted.promise;
  assert.equal(h.search.reserved.get('owner'), 8_000);

  const exaBlocked = await queryExa(h.search, 'owner', checkedQuery('blend query'), {
    runId: 'r1',
  });
  assert.equal(exaBlocked.status, 'over_cap');
  if (exaBlocked.status === 'over_cap') assert.equal(exaBlocked.reason, 'budget');
  assert.equal(h.calls.filter((call) => call.url.includes('exa.ai')).length, 0);

  releaseTavily.resolve();
  const tavilyDone = await tavilyPromise;
  assert.equal(tavilyDone.status, 'ok');
  assert.equal(h.search.reserved.get('owner'), undefined);
  assert.equal(h.events('owner').length, 1);

  const exaAfterSpend = await queryExa(h.search, 'owner', checkedQuery('second query'));
  assert.equal(exaAfterSpend.status, 'over_cap');
  if (exaAfterSpend.status === 'over_cap') assert.equal(exaAfterSpend.reason, 'budget');
  assert.equal(h.calls.filter((call) => call.url.includes('exa.ai')).length, 0);

  h.budgets.setCap('owner', 'web_search', null);
  h.budgets.setOverall('owner', 0.01);
  const exaOverallBlocked = await queryExa(h.search, 'owner', checkedQuery('overall query'));
  assert.equal(exaOverallBlocked.status, 'over_cap');
  if (exaOverallBlocked.status === 'over_cap') assert.equal(exaOverallBlocked.reason, 'overall');
  assert.equal(h.search.reserved.get('owner'), undefined);
  assert.equal(h.calls.filter((call) => call.url.includes('exa.ai')).length, 0);
});

test('shared-owner accounting enforces owner caps and unknown holds while keeping Exa private to the owner', async () => {
  let exaStatus = 200;
  const h = createHarness((url) => {
    if (url.includes('exa.ai')) {
      return exaStatus === 200
        ? exaResponse('https://exa.example.test/owner', 'Owner Exa')
        : new Response('{}', { status: exaStatus });
    }
    return tavilyResponse('https://tavily.example.test/shared', 'Shared Tavily');
  });
  h.keys.set('owner', 'tavily', TAVILY_KEY);
  h.keys.set('owner', EXA_SEARCH, EXA_KEY);
  h.credentials.setShared('tavily', true);

  const memberExa = await queryExa(h.search, 'account:b', checkedQuery('private exa'));
  assert.equal(memberExa.status, 'no_key');
  assert.equal(h.calls.length, 0);

  const memberTavily = await h.search.search(
    'account:b',
    { query: 'shared tavily' },
    { runId: 'r-shared' },
  );
  assert.equal(memberTavily.status, 'ok');
  const memberRows = h.events('account:b');
  assert.equal(memberRows.length, 1);
  assert.equal(memberRows[0]?.resource, 'tavily');
  assert.deepEqual(memberRows[0]?.meta, { depth: 'basic', via: 'owner' });
  assert.equal(h.search.capState('owner').spentMicros, 8_000);

  exaStatus = 502;
  const ownerExaFail = await queryExa(h.search, 'owner', checkedQuery('owner uncertain'));
  assert.equal(ownerExaFail.status, 'provider_error');
  assert.equal(h.search.holds.unknown('owner').length, 1);
  assert.equal(h.search.holds.unknown('owner')[0]?.resource, 'exa');
  assert.deepEqual(h.search.holds.unknown('account:b'), []);

  h.budgets.setCap('owner', 'web_search', 0.02);
  const blockedMember = await h.search.search(
    'account:b',
    { query: 'blocked by owner hold' },
    { runId: 'r-blocked' },
  );
  assert.equal(blockedMember.status, 'over_cap');
  assert.equal(String(blockedMember.message).includes(UNKNOWN_SPEND), true);
  assert.deepEqual(h.search.holds.unknown('account:b'), []);
});

test('cache isolates providers and accounts and invalidates on own and shared key rotation', async () => {
  const h = createHarness((url) => {
    if (url.includes('exa.ai')) return exaResponse('https://exa.example.test/item', 'Exa Item');
    return tavilyResponse('https://tavily.example.test/item', 'Tavily Item');
  });
  h.keys.set('owner', 'tavily', TAVILY_KEY);
  h.keys.set('owner', EXA_SEARCH, EXA_KEY);
  h.credentials.setShared('tavily', true);

  const ownerTavily = await h.search.search('owner', { query: 'same topic' }, ALLOWED_SCOPE);
  assert.equal(ownerTavily.status, 'ok');
  assert.equal(ownerTavily.cached, false);

  const ownerExa = await queryExa(h.search, 'owner', checkedQuery('same topic'));
  assert.equal(ownerExa.status, 'ok');
  if (ownerExa.status !== 'ok') return;
  assert.equal(ownerExa.cached, false);
  assert.equal(ownerExa.results[0]?.url, 'https://exa.example.test/item');

  const memberTavily = await h.search.search('account:b', { query: 'same topic' });
  assert.equal(memberTavily.status, 'ok');
  assert.equal(memberTavily.cached, false);

  h.keys.set('owner', EXA_SEARCH, EXA_KEY_2);
  const rotatedExa = await queryExa(h.search, 'owner', checkedQuery('same topic'));
  assert.equal(rotatedExa.status, 'ok');
  if (rotatedExa.status !== 'ok') return;
  assert.equal(rotatedExa.cached, false);
  assert.equal(h.calls.at(-1)?.apiKey, EXA_KEY_2);

  h.keys.set('owner', 'tavily', TAVILY_KEY_2);
  const memberAfterRotation = await h.search.search('account:b', { query: 'same topic' });
  assert.equal(memberAfterRotation.status, 'ok');
  assert.equal(memberAfterRotation.cached, false);
  assert.equal(h.calls.at(-1)?.auth, `Bearer ${TAVILY_KEY_2}`);
});

test('hold prevents duplicate outbound fetch and charge within one metered attempt', async () => {
  const h = createHarness(() => exaResponse('https://exa.example.test/once', 'Once'));
  h.keys.set('owner', EXA_SEARCH, EXA_KEY);

  const checked = checkedQuery('double dispatch');
  const attempt = runExaAttempt(h.search, checked);
  const duplicateViaExa = await h.search.queryProvider(
    'owner',
    EXA_SPEC,
    checked,
    async (key, hold) => {
      await attempt(key, hold);
      return attempt(key, hold);
    },
  );
  assert.equal(duplicateViaExa.status, 'provider_error');
  assert.equal(h.calls.length, 1);
  assert.equal(h.events('owner').length, 0);
  assert.equal(h.search.holds.unknown('owner').length, 1);
  assert.equal(h.search.holds.unknown('owner')[0]?.resource, 'exa');
  assert.equal(h.search.reserved.get('owner'), 7_000);

  await assert.rejects(
    h.search.queryProvider(
      'owner',
      EXA_SPEC,
      checkedQuery('direct double dispatch'),
      async (_key, hold) => {
        const guarded = hold.fetch(h.search.fetchImpl);
        await guarded('https://api.exa.ai/search', { method: 'POST' });
        await guarded('https://api.exa.ai/search', { method: 'POST' });
        return { results: [] };
      },
    ),
    /already dispatched/,
  );
  assert.equal(h.calls.length, 2);
  assert.equal(h.events('owner').length, 0);
  assert.equal(h.search.holds.unknown('owner').length, 2);
  assert.equal(h.search.holds.unknown('owner')[1]?.resource, 'exa');
  assert.equal(h.search.reserved.get('owner'), 14_000);
});
