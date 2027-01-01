import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Exit, Schema } from 'effect';
import { Privacy } from '../../server/access/index.ts';
import { Policy } from '../../server/policy/index.ts';
import { Costs } from '../../server/spend/costs.ts';
import { CostBudgets } from '../../server/spend/cost-budgets.ts';
import { Store } from '../../server/store/index.ts';
import { ExaSearch } from '../../server/tools/exa-search.ts';
import { HomeBackedSearch } from '../../server/tools/home-backed-search.ts';
import { HomeFirecrawl } from '../../server/tools/home-firecrawl.ts';
import { SearchPlan, resolveSearchPlan, searchPlanKey } from '../../server/tools/search-plan.ts';
import type { SearchPlanProvider } from '../../server/tools/search-plan.ts';
import { writeSearchPreference } from '../../server/tools/search-preferences.ts';
import type { SearchScope } from '../../server/tools/web-search-query.ts';
import { Credentials } from '../../server/vault/credentials.ts';
import { ProviderKeys } from '../../server/vault/provider-keys.ts';
import type { SearchAvailabilityValue } from '../../contracts/index.ts';
import type { RunLabels } from '../../server/trust/index.ts';

const KEY_SECRET = 'automatic-search-fixture-secret-only';
const EXA_KEY = 'exa-dev-automaticFixture0123456789';
const TAVILY_KEY = 'tvly-dev-automaticFixture0123456789';
const SECRET: RunLabels = {
  integrity: 'untrusted',
  confidentiality: 'secret',
  sources: [{ kind: 'vault', id: 'fixture', name: 'Fixture', at: 1 }],
};

function harness(t: TestContext, { host = false, home = false } = {}) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const bot = store.createBot({
    name: 'Researcher',
    instructions: 'Search.',
    provider: 'test',
    model: 'test',
  });
  store.addChat('chat', bot.id, 'Search');
  const privacy = new Privacy(store);
  privacy.recordBot(bot.id, 'owner');
  privacy.recordChat('chat', 'owner');
  const policy = new Policy(store);
  policy.owns = (account, id) => Boolean(id && privacy.ownsBot(account, id));
  const keys = new ProviderKeys(store.db, KEY_SECRET, { now: () => 1 });
  const credentials = new Credentials({ db: store.db, keys });
  const costs = new Costs(store.db);
  const budgets = new CostBudgets(store.db, { costs, periodStart: () => 0 });
  const calls: string[] = [];
  const recorded: SearchPlanProvider[] = [];
  let reply: (provider: string, init?: RequestInit) => Promise<Response> | Response = (provider) =>
    Response.json({
      results: [
        {
          url: `https://${provider}.example.test/page`,
          title: provider,
          content: 'Fixture',
          highlights: ['Fixture'],
        },
      ],
    });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const provider = url.hostname.includes('tavily') ? 'tavily' : 'exa';
    calls.push(provider);
    return reply(provider, init);
  };
  const hostCalls: string[] = [];
  const homeCalls: string[] = [];
  const search = new HomeBackedSearch(
    { keys, credentials, costs, budgets, fetch },
    home
      ? new HomeFirecrawl({
          base: 'https://home.example.test',
          fetch: async () => {
            homeCalls.push('home');
            return Response.json({
              success: true,
              data: { web: [{ url: 'https://home-result.example.test/page', title: 'Home' }] },
            });
          },
        })
      : null,
    host
      ? new ExaSearch({
          apiKey: 'exa-host-fixture-only',
          fetch: async () => {
            hostCalls.push('host');
            return Response.json({
              results: [
                { url: 'https://host.example.test/page', title: 'Host', highlights: ['Fixture'] },
              ],
            });
          },
        })
      : null,
  );
  policy.searchPlan = (account) => search.plan(account);
  const plan = (account: string) => {
    const exit = search.plan(account);
    assert.ok(Exit.isSuccess(exit));
    return exit.value;
  };
  let sequence = 0;
  const decide = (secret = false) =>
    policy.decideToolCall({
      name: 'web_search',
      args: { query: 'fixture query' },
      account: 'owner',
      chatId: 'chat',
      botId: bot.id,
      principals: [bot.id],
      rootRunId: 'root',
      requestKey: `search-${++sequence}`,
      deadline: Date.now() + 60_000,
      trust: secret ? { labels: SECRET, untrusted: true } : {},
    });
  const scope = (
    account = 'owner',
    key = searchPlanKey(plan(account)),
    cardId?: string,
  ): SearchScope => {
    const check = (provider: SearchPlanProvider, recordUsage: boolean) =>
      policy.decideSearchProvider({
        provider,
        account,
        chatId: 'chat',
        botId: bot.id,
        principals: [bot.id],
        rootRunId: 'root',
        searchPlanKey: key,
        recordUsage,
        ...(cardId ? { cardId, trust: { labels: SECRET, untrusted: true } } : {}),
      }).decision === 'allow';
    return {
      rootRunId: 'root',
      runId: 'run',
      chatId: 'chat',
      botId: bot.id,
      searchPlanKey: key,
      authorizeProvider: (provider) => check(provider, false),
      recordProviderUse: (provider) => {
        const allowed = check(provider, true);
        if (allowed) recorded.push(provider);
        return allowed;
      },
    };
  };
  const grant = (provider: SearchPlanProvider, method: 'GET' | 'POST' = 'POST') => {
    const id = `cap-${provider}-${method}`;
    const hostname = provider === 'exa' ? 'api.exa.ai' : 'api.tavily.com';
    store.db.prepare('INSERT INTO capabilities VALUES (?,?,?,?,?,?,?,?,?,?,NULL)').run(
      id,
      'owner',
      bot.id,
      'net.read',
      JSON.stringify({
        hosts: [hostname],
        methods: [method],
        ...(method === 'POST' ? { pathPrefix: '/search' } : {}),
        allowQuery: true,
      }),
      'private',
      Date.now(),
      Date.now() + 86_400_000,
      null,
      'owner',
    );
  };
  const usage = () => store.db.prepare('SELECT host FROM capability_usage ORDER BY rowid').all();
  return {
    store,
    policy,
    keys,
    credentials,
    costs,
    budgets,
    search,
    plan,
    calls,
    recorded,
    hostCalls,
    homeCalls,
    decide,
    scope,
    grant,
    usage,
    reply: (next: typeof reply) => {
      reply = next;
    },
  };
}

test('pure Automatic plans select only readable providers, in Tavily then Exa order, while explicit routes keep exclusions and strategy', () => {
  assert.ok(
    Exit.isFailure(
      Schema.decodeUnknownExit(SearchPlan)({
        mode: 'automatic',
        strategy: 'priority',
        order: ['exa'],
        hostExa: true,
      }),
    ),
  );
  const statuses: SearchAvailabilityValue['tavily']['status'][] = [
    'available',
    'missing',
    'unreadable',
  ];
  for (const tavily of statuses) {
    for (const exa of statuses) {
      const availability = { tavily: { status: tavily }, exa: { status: exa } };
      const expected: SearchPlanProvider[] = [];
      if (tavily === 'available') expected.push('tavily');
      if (exa === 'available') expected.push('exa');
      assert.deepEqual(resolveSearchPlan(null, availability), {
        mode: 'automatic',
        strategy: 'priority',
        order: expected,
        hostExa: false,
      });
      for (const strategy of ['priority', 'blend'] as const) {
        assert.deepEqual(resolveSearchPlan({ strategy, order: ['exa'] }, availability, true), {
          mode: 'explicit',
          strategy,
          order: ['exa'],
          hostExa: false,
        });
      }
    }
  }
});

test('Automatic uses an existing personal Exa key without Tavily authority, records only actual sends, and isolates accounts', async (t) => {
  const h = harness(t);
  h.keys.set('owner', 'exa', EXA_KEY);
  assert.equal(h.search.hasKey('owner'), true);
  h.policy.save({
    rule: { scope: 'global', action: 'web_read', resource: 'tavily', decision: 'deny' },
    expectedRevision: h.policy.revision,
  });
  h.grant('exa');
  const allowed = h.decide();
  assert.equal(allowed?.decision, 'allow');
  assert.deepEqual(h.usage(), []);
  const unbound = await h.search.search('owner', { query: 'missing policy callbacks' });
  assert.equal(unbound.status, 'refused');
  assert.deepEqual(h.calls, []);
  const gate = h.scope();
  assert.equal(gate.authorizeProvider?.('exa'), true);
  assert.deepEqual(h.usage(), []);
  const first = await h.search.search('owner', { query: 'fixture query' }, gate);
  assert.equal(first.status, 'ok');
  assert.equal(first.provider, 'exa');
  assert.deepEqual(h.calls, ['exa']);
  assert.deepEqual(h.recorded, ['exa']);
  assert.equal(h.usage().length, 1);
  assert.equal(h.search.capState('owner').spentMicros, 7_000);
  const cached = await h.search.search('owner', { query: 'fixture query' }, h.scope());
  assert.equal(cached.cached, true);
  assert.deepEqual(h.recorded, ['exa']);
  assert.equal(h.usage().length, 1);
  const other = await h.search.search('member-1', { query: 'fixture query' }, h.scope('member-1'));
  assert.equal(other.status, 'no_key');
  assert.deepEqual(h.plan('member-1').order, []);
  assert.deepEqual(h.calls, ['exa']);
});

test('Automatic falls back from empty Tavily to Exa, while a successful Tavily leg leaves Exa uncharged', async (t) => {
  const h = harness(t);
  h.keys.set('owner', 'tavily', TAVILY_KEY);
  h.keys.set('owner', 'exa', EXA_KEY);
  h.grant('tavily');
  h.grant('exa');
  assert.equal(h.decide()?.decision, 'allow');
  assert.deepEqual(h.usage(), []);
  const first = await h.search.search('owner', { query: 'tavily succeeds' }, h.scope());
  assert.equal(first.provider, 'tavily');
  assert.deepEqual(h.recorded, ['tavily']);
  h.reply((provider) =>
    Response.json({
      results:
        provider === 'tavily'
          ? []
          : [{ url: 'https://exa.example.test/fallback', title: 'Exa', highlights: ['Fixture'] }],
    }),
  );
  const fallback = await h.search.search('owner', { query: 'tavily empty' }, h.scope());
  assert.equal(fallback.status, 'ok');
  assert.equal(fallback.provider, 'exa');
  assert.deepEqual(fallback.tried, ['tavily', 'exa']);
  assert.deepEqual(h.recorded, ['tavily', 'tavily', 'exa']);
  assert.equal(h.usage().length, 3);
  assert.equal(h.search.capState('owner').spentMicros, 23_000);
});

test('Automatic preflights the full provider set without recording, and never dispatches another leg to bypass a denied provider', async (t) => {
  const h = harness(t);
  h.keys.set('owner', 'tavily', TAVILY_KEY);
  h.keys.set('owner', 'exa', EXA_KEY);
  h.policy.save({
    rule: { scope: 'global', action: 'web_read', resource: 'exa', decision: 'deny' },
    expectedRevision: h.policy.revision,
  });
  assert.equal(h.decide()?.decision, 'deny');
  const refused = await h.search.search('owner', { query: 'denied fallback' }, h.scope());
  assert.equal(refused.status, 'refused');
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.recorded, []);
  assert.equal(h.search.reserved.size, 0);
});

test('Automatic ignores unreadable Tavily, keeps explicit exclusions, and never adds host or home providers to explicit searches', async (t) => {
  const h = harness(t, { host: true, home: true });
  h.keys.set('owner', 'tavily', TAVILY_KEY);
  h.keys.set('owner', 'exa', EXA_KEY);
  h.store.db.prepare("UPDATE provider_keys SET version=0 WHERE provider='tavily'").run();
  assert.deepEqual(h.plan('owner').order, []);
  const automatic = await h.search.search('owner', { query: 'unreadable primary' }, h.scope());
  assert.equal(automatic.status, 'ok');
  assert.deepEqual(h.calls, []);
  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['tavily'] });
  const excluded = await h.search.search('owner', { query: 'excluded exa' }, h.scope());
  assert.equal(excluded.status, 'no_key');
  assert.equal(excluded.reason, 'unreadable');
  assert.deepEqual(h.calls, []);
  assert.equal(h.hostCalls.length, 1);
  assert.equal(h.homeCalls.length, 0);
});

test('newly available providers invalidate pending approval and an already-authorized plan before dispatch', async (t) => {
  const h = harness(t);
  h.keys.set('owner', 'exa', EXA_KEY);
  const pending = h.decide(true);
  assert.ok(pending && 'card' in pending && pending.card);
  const card = pending.card;
  assert.deepEqual(card.payload.crossing?.hosts, ['api.exa.ai']);
  const oldScope = h.scope();
  h.keys.set('owner', 'tavily', TAVILY_KEY);
  assert.throws(
    () =>
      h.policy.decideCard(
        { id: card.id, fingerprint: card.fingerprint, decision: 'allow' },
        'owner',
      ),
    /changed|offered/i,
  );
  const refused = await h.search.search('owner', { query: 'stale plan' }, oldScope);
  assert.equal(refused.status, 'refused');
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.recorded, []);
  const active = h.scope();
  const authorize = active.authorizeProvider;
  active.authorizeProvider = (provider) => {
    const allowed = authorize?.(provider) === true;
    writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['exa'] });
    return allowed;
  };
  const changed = await h.search.search('owner', { query: 'changed during preflight' }, active);
  assert.equal(changed.status, 'refused');
  assert.deepEqual(h.calls, []);
  writeSearchPreference(h.store.db, 'owner', null);
  h.reply(() => {
    writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['tavily'] });
    return Response.json({ results: [] });
  });
  const changedAfterSend = await h.search.search(
    'owner',
    { query: 'changed before fallback' },
    h.scope(),
  );
  assert.equal(changedAfterSend.status, 'refused');
  assert.deepEqual(h.calls, ['tavily']);
  assert.deepEqual(h.recorded, ['tavily']);
  const applied = harness(t);
  applied.keys.set('owner', 'exa', EXA_KEY);
  const ask = applied.decide(true);
  assert.ok(ask && 'card' in ask && ask.card);
  const approved = ask.card;
  applied.policy.decideCard(
    {
      id: approved.id,
      fingerprint: approved.fingerprint,
      decision: 'allow',
    },
    'owner',
  );
  assert.equal(applied.decide(true)?.decision, 'allow');
  assert.equal(applied.policy.card(approved.id)?.status, 'applied');
  writeSearchPreference(applied.store.db, 'owner', { strategy: 'priority', order: ['exa'] });
  assert.equal(applied.scope('owner', undefined, approved.id).authorizeProvider?.('exa'), false);
});

test('Automatic fallback respects shared-owner holds and the combined budget before recording the next provider', async (t) => {
  const h = harness(t);
  h.keys.set('owner', 'tavily', TAVILY_KEY);
  h.keys.set('member-1', 'exa', EXA_KEY);
  h.budgets.setCap('owner', 'web_search', 0.01);
  h.budgets.setCap('member-1', 'web_search', 0.01);
  h.reply(() => Response.json({ results: [] }));
  const outcome = await h.search.search(
    'member-1',
    { query: 'shared fallback budget' },
    h.scope('member-1'),
  );
  assert.equal(outcome.status, 'over_cap');
  assert.deepEqual(h.calls, ['tavily']);
  assert.deepEqual(h.recorded, ['tavily']);
  assert.equal(h.search.capState('owner').spentMicros, 8_000);
  assert.equal(h.search.capState('member-1').spentMicros, 8_000);
  assert.equal(h.search.reserved.size, 0);
});

test('Automatic Exa cancellation interrupts transport, retains the unknown hold, and never starts a fallback', async (t) => {
  const h = harness(t);
  h.keys.set('owner', 'exa', EXA_KEY);
  let started: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  h.reply(async (_provider, init) => {
    started();
    await new Promise<void>((resolve) =>
      init?.signal?.addEventListener('abort', () => resolve(), { once: true }),
    );
    init?.signal?.throwIfAborted();
    return Response.json({ results: [] });
  });
  const controller = new AbortController();
  const pending = h.search.search(
    'owner',
    { query: 'cancel automatic' },
    { ...h.scope(), signal: controller.signal },
  );
  await ready;
  controller.abort(new DOMException('Cancelled', 'AbortError'));
  await assert.rejects(pending, (error) => error === controller.signal.reason);
  assert.deepEqual(h.calls, ['exa']);
  assert.equal(h.search.holds.unknown('owner').length, 1);
  assert.equal(h.search.capState('owner').spentMicros, 0);
});

test('Automatic retains missing-key setup and host Exa and home Firecrawl fallback without personal provider charges', async (t) => {
  const missing = harness(t);
  const setup = await missing.search.search(
    'owner',
    { query: 'missing providers' },
    missing.scope(),
  );
  assert.equal(setup.status, 'no_key');
  assert.equal(setup.provider, 'tavily');
  assert.deepEqual(missing.calls, []);
  assert.deepEqual(missing.recorded, []);
  const host = harness(t, { host: true });
  host.policy.save({
    rule: { scope: 'global', action: 'web_read', resource: 'tavily', decision: 'deny' },
    expectedRevision: host.policy.revision,
  });
  assert.equal(host.decide()?.decision, 'allow');
  const hosted = await host.search.search('owner', { query: 'host only' }, host.scope());
  assert.equal(hosted.status, 'ok');
  assert.equal(hosted.provider, 'exa');
  assert.deepEqual(host.calls, []);
  assert.deepEqual(host.recorded, ['exa']);
  assert.equal(host.search.capState('owner').spentMicros, 0);
  const home = harness(t, { home: true });
  home.keys.set('owner', 'exa', EXA_KEY);
  home.reply(() => new Response('{}', { status: 502 }));
  const homeResult = await home.search.search(
    'owner',
    { query: 'personal failure home fallback' },
    home.scope(),
  );
  assert.equal(homeResult.status, 'ok');
  assert.equal(homeResult.provider, 'home_firecrawl');
  assert.match(String(homeResult.message), /Exa could not search/);
  assert.deepEqual(home.homeCalls, ['home']);
  assert.deepEqual(home.recorded, ['exa']);
});

test('Automatic chooses one host Exa transport over personal Exa, blends Tavily, and keeps explicit Exa personal', async (t) => {
  const h = harness(t, { host: true });
  h.keys.set('owner', 'tavily', TAVILY_KEY);
  h.keys.set('owner', 'exa', EXA_KEY);
  h.grant('exa');
  assert.equal(h.decide()?.decision, 'allow');
  const automatic = await h.search.search('owner', { query: 'host and personal' }, h.scope());
  assert.equal(automatic.status, 'ok');
  assert.equal(automatic.results?.length, 2);
  assert.deepEqual(h.calls, ['tavily']);
  assert.deepEqual(h.hostCalls, ['host']);
  assert.equal(h.recorded.filter((provider) => provider === 'exa').length, 1);
  assert.equal(h.usage().length, 1);
  assert.equal(h.search.capState('owner').spentMicros, 8_000);
  h.keys.remove('owner', 'tavily');
  assert.equal(
    (await h.search.search('owner', { query: 'host plus personal only' }, h.scope())).status,
    'ok',
  );
  assert.deepEqual(h.calls, ['tavily']);
  assert.deepEqual(h.hostCalls, ['host', 'host']);
  assert.equal(h.usage().length, 2);
  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['exa'] });
  const explicit = await h.search.search('owner', { query: 'personal explicitly' }, h.scope());
  assert.equal(explicit.status, 'ok');
  assert.deepEqual(h.calls, ['tavily', 'exa']);
  assert.deepEqual(h.hostCalls, ['host', 'host']);
  assert.equal(h.search.capState('owner').spentMicros, 15_000);
});

test('legacy Tavily Automatic honors GET-only authority and does not also consume a POST grant', async (t) => {
  for (const withPost of [false, true]) {
    const h = harness(t);
    h.keys.set('owner', 'tavily', TAVILY_KEY);
    h.grant('tavily', 'GET');
    if (withPost) h.grant('tavily', 'POST');
    const allowed = h.decide();
    assert.ok(
      allowed && allowed.decision === 'allow' && 'searchPlanKey' in allowed,
      JSON.stringify(allowed),
    );
    assert.equal(h.usage().length, 1);
    const key = allowed.searchPlanKey;
    assert.equal(typeof key, 'string');
    const check = (recordUsage: boolean) => {
      const decision = h.policy.decideSearchProvider({
        provider: 'tavily',
        account: 'owner',
        chatId: 'chat',
        botId: h.store.chat('chat').botId,
        principals: [h.store.chat('chat').botId],
        rootRunId: 'root',
        searchPlanKey: key,
        recordUsage,
        recordedCrossing: { capabilityId: 'cap-tavily-GET', hosts: ['api.tavily.com'] },
      });
      assert.equal(decision.capabilityId, 'cap-tavily-GET');
      return decision.decision === 'allow';
    };
    const outcome = await h.search.search(
      'owner',
      { query: `legacy get ${withPost}` },
      {
        searchPlanKey: key,
        authorizeProvider: () => check(false),
        recordProviderUse: () => check(true),
      },
    );
    assert.equal(outcome.status, 'ok');
    assert.deepEqual(h.calls, ['tavily']);
    assert.equal(h.usage().length, 1);
    const usages = h.store.db.prepare('SELECT capabilityId FROM capability_usage').all();
    assert.equal(usages[0]?.capabilityId, 'cap-tavily-GET');
  }
});
