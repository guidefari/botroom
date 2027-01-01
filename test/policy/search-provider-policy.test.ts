import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Deferred, Effect } from 'effect';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { Type } from 'typebox';
import type { Static, TSchema } from 'typebox';
import { Privacy, createAccess } from '../../server/access/index.ts';
import { createHttpServer } from '../../server/entry/http-server.ts';
import { Execution } from '../../server/execution/execution.ts';
import { Policy, searchProviderRoute, toolCrossing } from '../../server/policy/index.ts';
import type { SearchProviderDecisionRequest } from '../../server/policy/index.ts';
import { createRuntime } from '../../server/runtime/compose.ts';
import { CostBudgets } from '../../server/spend/cost-budgets.ts';
import { Costs } from '../../server/spend/costs.ts';
import { Store } from '../../server/store/store.ts';
import { writeSearchPreference } from '../../server/tools/search-preferences.ts';
import { webSearchTool } from '../../server/tools/web-search-tool.ts';
import type { ToolChildAuthority } from '../../server/tools/web-search-tool.ts';
import { WebSearch } from '../../server/tools/web-search.ts';
import type {
  SearchOutcome,
  SearchScope,
  WebSearchInput,
} from '../../server/tools/web-search-query.ts';
import { ProviderKeys } from '../../server/vault/provider-keys.ts';
import type { TestContext } from 'node:test';
import { scripted } from '../support/delegation-fixture.ts';

const TEST_SECRET = 'test-secret-that-is-long-enough-1234';
const TAVILY_KEY = 'tvly-dev-fixtureKey0123456789';
const EXA_KEY = 'exa-dev-fixtureKey0123456789';

const WEB = {
  integrity: 'untrusted',
  confidentiality: 'public',
  sources: [{ kind: 'web', id: 'w1', name: 'Web', at: 1 }],
};
const MAIL = {
  integrity: 'untrusted',
  confidentiality: 'private',
  sources: [{ kind: 'mail', id: 'm1', name: 'Mail', at: 1 }],
};
const SECRET = {
  integrity: 'untrusted',
  confidentiality: 'secret',
  sources: [{ kind: 'vault', id: 'v1', name: 'Secret', at: 1 }],
};

function createHarness(t: TestContext) {
  const store = new Store(':memory:');
  const execution = new Execution(store.db);
  const policy = new Policy(store);
  const bot = store.createBot({
    name: 'Researcher',
    instructions: 'Search',
    provider: 'fake',
    model: 'fake',
  });
  const parentBot = store.createBot({
    name: 'Lead',
    instructions: 'Delegate',
    provider: 'fake',
    model: 'fake',
  });
  store.addChat('chat-1', bot.id, 'Search');
  const privacy = new Privacy(store);
  privacy.recordBot(bot.id, 'owner');
  privacy.recordBot(parentBot.id, 'owner');
  privacy.recordChat('chat-1', 'owner');
  policy.owns = (account, botId) => (botId ? privacy.ownsBot(account, botId) : false);
  t.after(() => {
    execution.close();
    store.close();
  });
  const decide = (
    provider: unknown,
    extra: Partial<Omit<SearchProviderDecisionRequest, 'provider'>> = {},
  ) =>
    policy.decideSearchProvider({
      provider,
      chatId: 'chat-1',
      botId: bot.id,
      account: 'owner',
      principals: [bot.id],
      ...extra,
    });
  const insertPostGrant = (host: string, pathPrefix = '/search', account = 'owner') => {
    const id = randomUUID();
    const now = Date.now();
    store.db
      .prepare('INSERT INTO capabilities VALUES (?,?,?,?,?,?,?,?,?,?,NULL)')
      .run(
        id,
        account,
        bot.id,
        'net.read',
        JSON.stringify({ hosts: [host], methods: ['POST'], pathPrefix, allowQuery: true }),
        'private',
        now,
        now + 86_400_000,
        null,
        account,
      );
    return { id };
  };
  const usageRows = () =>
    store.db
      .prepare('SELECT capabilityId, host, method, decision FROM capability_usage ORDER BY id')
      .all()
      .map((row) => ({ ...row }));
  const saveRule = (rule: Record<string, unknown>) =>
    policy.save({ rule, expectedRevision: policy.revision });
  return {
    store,
    policy,
    privacy,
    bot,
    parentBot,
    decide,
    insertPostGrant,
    usageRows,
    saveRule,
  };
}

test('decideSearchProvider enforces provider resource, hostname, lineage, and fails closed on unknown routes', (t) => {
  const h = createHarness(t);
  assert.deepEqual(searchProviderRoute('exa'), { provider: 'exa', hostname: 'api.exa.ai' });
  assert.deepEqual(searchProviderRoute('tavily'), {
    provider: 'tavily',
    hostname: 'api.tavily.com',
  });
  const defaultCrossing = toolCrossing('web_search', { query: 'status' });
  assert.equal(defaultCrossing?.hosts?.includes('api.tavily.com'), true);
  assert.equal(defaultCrossing?.hosts?.includes('api.exa.ai'), false);
  for (const invalid of ['treg', 'home_firecrawl', '', 'exa ', null, undefined]) {
    assert.equal(searchProviderRoute(invalid), null);
    assert.equal(h.decide(invalid).decision, 'deny');
  }
  assert.equal(h.decide('exa', { principals: [] }).decision, 'deny');

  h.saveRule({
    scope: 'bot',
    botId: h.bot.id,
    action: 'web_read',
    decision: 'deny',
    resource: 'exa',
  });
  assert.equal(h.decide('exa').decision, 'deny');
  assert.equal(h.decide('tavily').decision, 'allow');

  const otherBot = h.store.createBot({
    name: 'Other',
    instructions: 'Search',
    provider: 'fake',
    model: 'fake',
  });
  h.privacy.recordBot(otherBot.id, 'owner');
  assert.equal(
    h.decide('exa', { botId: otherBot.id, principals: [h.bot.id, otherBot.id] }).decision,
    'deny',
  );

  const denyTavily = h.saveRule({
    scope: 'bot',
    botId: otherBot.id,
    action: 'web_read',
    decision: 'deny',
    resource: 'api.tavily.com',
  });
  assert.equal(
    h.decide('tavily', { botId: otherBot.id, principals: [otherBot.id] }).decision,
    'deny',
  );
  assert.equal(
    h.decide('exa', { botId: otherBot.id, principals: [otherBot.id] }).decision,
    'allow',
  );
  h.policy.revoke({ id: denyTavily.savedRuleId, expectedRevision: h.policy.revision });

  h.saveRule({
    scope: 'global',
    action: 'web_read',
    decision: 'deny',
    resource: 'api.exa.ai',
  });
  assert.equal(h.decide('exa', { botId: otherBot.id, principals: [otherBot.id] }).decision, 'deny');
  assert.equal(
    h.decide('tavily', { botId: otherBot.id, principals: [otherBot.id] }).decision,
    'allow',
  );
});

test('plain searches allow non-secret public/private runs while secret runs, unapproved hosts, and revoked delegation fail closed', (t) => {
  const h = createHarness(t);
  const routes: ReadonlyArray<'exa' | 'tavily'> = ['exa', 'tavily'];
  for (const labels of [WEB, MAIL]) {
    for (const unattended of [false, true]) {
      for (const provider of routes) {
        const decision = h.decide(provider, {
          rootRunId: 'root-1',
          trust: { labels, untrusted: true, unattended },
        });
        assert.equal(decision.decision, 'allow', `${provider} ${labels.confidentiality}`);
      }
    }
  }

  const exaGrant = h.insertPostGrant('api.exa.ai');
  assert.equal(
    h.decide('exa', {
      rootRunId: 'root-secret',
      grants: [exaGrant.id],
      trust: { labels: SECRET, untrusted: true, unattended: false },
    }).decision,
    'ask',
  );
  assert.equal(
    h.decide('exa', {
      rootRunId: 'root-secret',
      trust: { labels: SECRET, untrusted: true, unattended: true },
    }).decision,
    'deny',
  );

  const secretCall = h.policy.decideToolCall({
    name: 'web_search',
    args: { query: 'status' },
    chatId: 'chat-1',
    botId: h.bot.id,
    account: 'owner',
    principals: [h.bot.id],
    rootRunId: 'root-card',
    trust: { labels: SECRET, untrusted: true, unattended: false },
    requestKey: 'secret-search-card',
    deadline: Date.now() + 60_000,
  });
  assert.equal(secretCall?.decision, 'ask');
  const card = secretCall && 'card' in secretCall ? secretCall.card : undefined;
  assert.ok(card);
  assert.equal(card.payload.review?.destination, 'api.tavily.com');
  assert.equal(card.payload.crossing?.hosts?.includes('api.exa.ai'), false);
  h.policy.decideCard({ id: card.id, fingerprint: card.fingerprint, decision: 'allow' }, 'owner');
  const spentCall = h.policy.decideToolCall({
    name: 'web_search',
    args: { query: 'status' },
    chatId: 'chat-1',
    botId: h.bot.id,
    account: 'owner',
    principals: [h.bot.id],
    rootRunId: 'root-card',
    trust: { labels: SECRET, untrusted: true, unattended: false },
    requestKey: 'secret-search-card-2',
    deadline: Date.now() + 60_000,
  });
  assert.equal(spentCall?.decision, 'allow');
  assert.equal(spentCall && 'cardId' in spentCall ? spentCall.cardId : undefined, card.id);
  const secretCardContext = {
    rootRunId: 'root-card',
    trust: { labels: SECRET, untrusted: true, unattended: false },
    cardId: card.id,
  };
  assert.equal(h.decide('tavily', secretCardContext).decision, 'allow');
  assert.equal(h.decide('exa', secretCardContext).decision, 'ask');
  assert.equal(
    h.decide('tavily', { ...secretCardContext, account: 'account:member' }).decision,
    'ask',
  );
  h.store.db.prepare('UPDATE policy_cards SET deadline=? WHERE id=?').run(Date.now() - 1, card.id);
  assert.equal(h.decide('tavily', secretCardContext).decision, 'ask');

  h.policy.delegatedAuthority = () => {
    throw new Error('The teammate task ended before this crossing.');
  };
  assert.equal(
    h.decide('exa', {
      principals: [h.parentBot.id, h.bot.id],
      rootRunId: 'root-delegated',
      trust: { labels: MAIL, untrusted: true, unattended: false },
    }).decision,
    'deny',
  );
});

test('decideSearchProvider uses real POST /search method, blocks GET-to-POST elevation, and scopes narrow host grants', (t) => {
  const h = createHarness(t);
  const getOnlyExa = h.policy.grantCapability({
    account: 'owner',
    botId: h.bot.id,
    sink: 'net.read',
    dataClass: 'private',
    scope: { hosts: ['api.exa.ai'], methods: ['GET'], allowQuery: true },
    expiresAt: Date.now() + 86_400_000,
    createdBy: 'owner',
  });
  const wrongPathExa = h.insertPostGrant('api.exa.ai', '/usage');
  const exaGrant = h.insertPostGrant('api.exa.ai', '/search');
  const tavilyGrant = h.insertPostGrant('api.tavily.com', '/search');
  const mailTrust = { rootRunId: 'root-1', trust: { labels: MAIL, untrusted: true } };

  const getOnlyAttempt = h.decide('exa', { ...mailTrust, grants: [getOnlyExa.id] });
  assert.equal(getOnlyAttempt.decision, 'allow');
  assert.equal(getOnlyAttempt.capabilityId, null);
  assert.equal(h.usageRows().length, 0);

  const wrongPathAttempt = h.decide('exa', { ...mailTrust, grants: [wrongPathExa.id] });
  assert.equal(wrongPathAttempt.decision, 'allow');
  assert.equal(wrongPathAttempt.capabilityId, null);
  assert.equal(h.usageRows().length, 0);

  const probeOnly = h.decide('exa', { ...mailTrust, grants: [exaGrant.id] });
  assert.equal(probeOnly.decision, 'allow');
  assert.equal(probeOnly.capabilityId, exaGrant.id);
  assert.equal(h.usageRows().length, 0);

  const narrowTask = h.decide('exa', { ...mailTrust, grants: [tavilyGrant.id], recordUsage: true });
  assert.equal(narrowTask.decision, 'allow');
  assert.equal(narrowTask.capabilityId, null);
  assert.equal(h.usageRows().length, 0);

  const otherAccount = h.decide('exa', {
    ...mailTrust,
    account: 'account:member',
    recordUsage: true,
  });
  assert.equal(otherAccount.decision, 'allow');
  assert.equal(otherAccount.capabilityId, null);
  assert.equal(h.usageRows().length, 0);

  const outerRecordedTavily = h.decide('tavily', {
    ...mailTrust,
    grants: [tavilyGrant.id],
    recordUsage: true,
    recordedCrossing: { capabilityId: tavilyGrant.id, hosts: ['api.tavily.com'] },
  });
  assert.equal(outerRecordedTavily.decision, 'allow');
  assert.equal(outerRecordedTavily.capabilityId, tavilyGrant.id);
  assert.equal(h.usageRows().length, 0);

  const matched = h.decide('exa', {
    ...mailTrust,
    grants: [exaGrant.id],
    recordUsage: true,
    recordedCrossing: { capabilityId: tavilyGrant.id, hosts: ['api.tavily.com'] },
  });
  assert.equal(matched.decision, 'allow');
  assert.equal(matched.capabilityId, exaGrant.id);
  assert.deepEqual(h.usageRows(), [
    { capabilityId: exaGrant.id, host: 'api.exa.ai', method: 'POST', decision: 'allowed' },
  ]);

  h.store.db.exec(`
    CREATE TRIGGER block_capability_usage_insert
    BEFORE INSERT ON capability_usage
    BEGIN
      SELECT RAISE(ABORT, 'usage table locked');
    END;
  `);
  assert.equal(
    h.decide('exa', { ...mailTrust, grants: [exaGrant.id], recordUsage: true }).decision,
    'deny',
  );
  assert.equal(h.decide('exa', { ...mailTrust, grants: [exaGrant.id] }).decision, 'allow');
});

test('webSearchTool exposes synchronous SearchScope.authorizeProvider for router preflight and watches actual missing provider', async (t) => {
  const h = createHarness(t);
  let lastScope: SearchScope | undefined;
  let nextOutcome: SearchOutcome = {
    status: 'no_key',
    provider: 'exa',
    reason: 'missing',
    message: 'Missing Exa key.',
  };
  let activeChild: ToolChildAuthority = null;
  let activeTrust: { labels?: typeof MAIL | typeof SECRET; untrusted?: boolean } = {
    labels: MAIL,
    untrusted: true,
  };
  let activeCrossing: {
    cardId?: string;
    capabilityId?: string | null;
    hosts?: string[];
  } | null = null;
  const watched: Array<{ chatId: string; provider: string }> = [];
  let now = 1_000;

  let webSearchParameters: TSchema | null = null;
  const searchHandlers: Array<
    (args: {
      source?: 'x' | 'reddit' | 'g2' | 'amazon';
      query: string;
      freshness?: string;
      site?: string;
      max_results?: number;
    }) => unknown
  > = [];

  webSearchTool<string>({
    tool: <Schema extends TSchema>(
      name: string,
      _description: string,
      parameters: Schema,
      run: (
        args: Static<Schema>,
        api: unknown,
        context: typeof BACKGROUND_CONTEXT,
        chat: { id: string; parentId: null; lineage: string[] },
        bot: { id: string },
        capture: {
          run: { id: string; rootRunId: string; chatId: string; deadline: number };
          taskId: string;
          crossing?: { cardId?: string; capabilityId?: string | null; hosts?: string[] } | null;
        },
      ) => unknown,
    ) => {
      webSearchParameters = parameters;
      searchHandlers.push((args) =>
        run(
          Object(args),
          {},
          BACKGROUND_CONTEXT,
          { id: 'chat-1', parentId: null, lineage: [] },
          { id: h.bot.id },
          {
            run: { id: 'run-1', rootRunId: 'root-1', chatId: 'chat-1', deadline: 60_000 },
            taskId: 'task-1',
            crossing: activeCrossing,
          },
        ),
      );
      return name;
    },
    Type,
    deps: {
      accountOf: () => 'owner',
      policy: h.policy,
      childAuthority: () => activeChild,
      trustOfRoot: () => activeTrust,
      initiativeRoot: () => false,
      webSearch: {
        search: async (
          _account: string,
          _args: WebSearchInput | null | undefined,
          scope?: SearchScope,
        ) => {
          lastScope = scope;
          return nextOutcome;
        },
      },
      watchSearchSetup: (chatId, _run, provider) => {
        watched.push({ chatId, provider });
        return `watch-${watched.length}`;
      },
      clock: () => now,
    },
  });

  assert.ok(webSearchParameters);
  const schemaRecord: Record<string, unknown> = Object(webSearchParameters);
  const schemaProperties = schemaRecord.properties;
  assert.ok(schemaProperties && typeof schemaProperties === 'object');
  assert.equal('provider' in schemaProperties, false);
  assert.equal(schemaRecord.additionalProperties, false);

  const runSearch = searchHandlers[0];
  assert.ok(runSearch);
  const invoke = async (args: {
    source?: 'x' | 'reddit' | 'g2' | 'amazon';
    query: string;
  }): Promise<string> => {
    const out = await runSearch(args);
    assert.equal(typeof out, 'string');
    return String(out);
  };

  const exaGrant = h.insertPostGrant('api.exa.ai');
  const tavilyGrant = h.insertPostGrant('api.tavily.com');

  const exaNoKey = JSON.parse(await invoke({ query: 'effect v4' }));
  assert.equal(exaNoKey.resumable, true);
  assert.deepEqual(watched, [{ chatId: 'chat-1', provider: 'exa' }]);
  assert.equal(h.usageRows().length, 0);
  assert.equal(typeof lastScope?.authorizeProvider, 'function');
  assert.equal(typeof lastScope?.recordProviderUse, 'function');
  assert.equal(lastScope?.authorizeProvider?.('tavily'), true);
  assert.equal(lastScope?.authorizeProvider?.('exa'), true);
  assert.equal(h.usageRows().length, 0);
  assert.equal(lastScope?.recordProviderUse?.('exa'), true);
  assert.equal(lastScope?.recordProviderUse?.('exa'), true);
  assert.deepEqual(h.usageRows(), [
    { capabilityId: exaGrant.id, host: 'api.exa.ai', method: 'POST', decision: 'allowed' },
  ]);

  activeCrossing = { capabilityId: tavilyGrant.id, hosts: ['api.tavily.com'] };
  nextOutcome = { status: 'ok', provider: 'tavily', results: [] };
  await invoke({ query: 'outer already recorded tavily' });
  assert.equal(lastScope?.authorizeProvider?.('tavily'), true);
  assert.equal(lastScope?.recordProviderUse?.('tavily'), true);
  assert.equal(h.usageRows().length, 1);
  activeCrossing = null;

  const searchDb = new DatabaseSync(':memory:');
  const searchKeys = new ProviderKeys(searchDb, TEST_SECRET);
  const searchCosts = new Costs(searchDb);
  const searchBudgets = new CostBudgets(searchDb, { costs: searchCosts });
  const dispatched: string[] = [];
  const webSearch = new WebSearch({
    keys: searchKeys,
    costs: searchCosts,
    budgets: searchBudgets,
    fetch: async (url) => {
      dispatched.push(String(url));
      return Response.json({
        results: [{ url: 'https://example.com/cached', title: 'Cached', content: 'ok' }],
      });
    },
  });
  writeSearchPreference(searchDb, 'owner', { strategy: 'priority', order: ['tavily', 'exa'] });
  await invoke({ query: 'priority-no-key' });
  assert.equal(
    (await webSearch.search('owner', { query: 'effect v4' }, lastScope)).status,
    'no_key',
  );
  assert.equal(h.usageRows().length, 1);

  searchKeys.set('owner', 'tavily', TAVILY_KEY);
  searchBudgets.setCap('owner', 'web_search', 0.01);
  await invoke({ query: 'priority-live' });
  const live = await webSearch.search('owner', { query: 'effect v4' }, lastScope);
  assert.equal(live.status, 'ok');
  assert.equal(live.cached, false);
  assert.equal(h.usageRows().length, 2);
  assert.deepEqual(h.usageRows()[1], {
    capabilityId: tavilyGrant.id,
    host: 'api.tavily.com',
    method: 'POST',
    decision: 'allowed',
  });

  await invoke({ query: 'priority-cached' });
  const cached = await webSearch.search('owner', { query: 'effect v4' }, lastScope);
  assert.equal(cached.status, 'ok');
  assert.equal(cached.cached, true);
  assert.equal(h.usageRows().length, 2);
  assert.equal(dispatched.length, 1);

  await invoke({ query: 'priority-over-cap' });
  assert.equal(
    (await webSearch.search('owner', { query: 'effect v4 over cap' }, lastScope)).status,
    'over_cap',
  );
  assert.equal(h.usageRows().length, 2);
  assert.equal(dispatched.length, 1);

  nextOutcome = { status: 'no_key', provider: 'tavily', message: 'Missing Tavily key.' };
  const tavilyNoKey = JSON.parse(await invoke({ query: 'effect v4' }));
  assert.equal(tavilyNoKey.resumable, true);
  assert.deepEqual(watched.at(-1), { chatId: 'chat-1', provider: 'tavily' });

  for (const skipOutcome of [
    { status: 'no_key', provider: 'exa', reason: 'rejected', message: 'Rejected.' },
    { status: 'no_key', provider: 'exa', reason: 'unreadable', message: 'Unreadable.' },
    { status: 'no_key', provider: 'treg', message: 'Treg.' },
    { status: 'no_key', message: 'No provider.' },
  ] satisfies SearchOutcome[]) {
    const before = watched.length;
    nextOutcome = skipOutcome;
    const parsed = JSON.parse(await invoke({ query: 'effect v4' }));
    assert.equal(parsed.resumable, undefined);
    assert.equal(watched.length, before);
  }

  const tregBefore = watched.length;
  nextOutcome = { status: 'no_key', provider: 'exa', message: 'Should not watch for Treg.' };
  await invoke({ source: 'reddit', query: 'effect v4' });
  assert.equal(watched.length, tregBefore);
  assert.equal(lastScope?.authorizeProvider?.('exa'), false);
  assert.equal(lastScope?.authorizeProvider?.('tavily'), false);

  h.saveRule({
    scope: 'bot',
    botId: h.bot.id,
    action: 'web_read',
    decision: 'deny',
    resource: 'exa',
  });
  const deniedBefore = watched.length;
  nextOutcome = { status: 'no_key', provider: 'exa', reason: 'missing', message: 'Missing Exa.' };
  await invoke({ query: 'effect v4', ...Object({ provider: 'tavily' }) });
  assert.equal(watched.length, deniedBefore);
  assert.equal(lastScope?.authorizeProvider?.('exa'), false);
  assert.equal(lastScope?.recordProviderUse?.('exa'), false);
  assert.equal(lastScope?.authorizeProvider?.('tavily'), true);

  dispatched.length = 0;
  writeSearchPreference(searchDb, 'owner', { strategy: 'blend', order: ['tavily', 'exa'] });
  const deniedBlend = await webSearch.search('owner', { query: 'blend denied' }, lastScope);
  assert.equal(deniedBlend.status, 'refused');
  assert.equal(deniedBlend.reason, 'policy');
  assert.equal(deniedBlend.provider, 'exa');
  assert.deepEqual(dispatched, []);
  assert.equal(h.usageRows().length, 2);

  now = 1_000;
  const deniedChildren: ToolChildAuthority[] = [
    { kind: 'helper', authority: null },
    {
      kind: 'helper',
      authority: {
        principals: [h.bot.id],
        requester: 'owner',
        grants: [],
        tools: { web_search: 'ask' },
        expiresAt: 2_000,
      },
    },
    {
      kind: 'teammate',
      task: true,
      authority: {
        principals: [h.bot.id],
        requester: 'owner',
        grants: [],
        tools: { web_read: 'allow' },
        expiresAt: 2_000,
      },
    },
    {
      kind: 'teammate',
      task: true,
      authority: {
        principals: [h.bot.id],
        requester: 'owner',
        grants: [],
        tools: { web_search: 'allow' },
        expiresAt: 500,
      },
    },
  ];
  for (const deniedChild of deniedChildren) {
    activeChild = deniedChild;
    assert.equal(lastScope?.authorizeProvider?.('tavily'), false);
  }
  activeChild = null;
  activeTrust = { labels: SECRET, untrusted: true };
  assert.equal(lastScope?.authorizeProvider?.('tavily'), false);
});

test('search-key recovery replans Automatic, respects explicit routes, current policy and account, and delivers once', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'botroom-search-policy-ready-'));
  let searches = 0;
  let resumeSearch = Deferred.makeUnsafe<void>();
  const fetchImpl: typeof globalThis.fetch = async (url) => {
    assert.equal(new URL(String(url)).hostname, 'api.exa.ai');
    searches++;
    return Response.json({
      results: [{ url: 'https://example.com/exa', title: 'Exa result', text: 'Snippet' }],
    });
  };
  const runtime = await createRuntime(dir, {
    models: scripted([], {
      current: ({ step, input }) => {
        if (step !== 0) return undefined;
        if (input === 'delegate recovery')
          return { tool: ['message_bot', { bot: 'PA', message: 'Search the web for delegated' }] };
        return {
          tool: ['web_search', { query: input.slice(0, 80) }],
          wait: input.startsWith('The blocker for')
            ? Effect.runPromise(Deferred.await(resumeSearch))
            : undefined,
        };
      },
    }),
    keySecret: TEST_SECRET,
    webSearch: { fetch: fetchImpl },
    modelChoices: [{ provider: 'openai', id: 'gpt-4.1', name: 'Scripted' }],
  });
  const origin = 'http://localhost:4332';
  const access = await createAccess({
    path: join(dir, 'access.sqlite'),
    origin,
    secret: TEST_SECRET,
    ownerLogin: 'owner@example.test',
  });
  const server = createHttpServer(runtime, { access, publicOrigin: origin, serveWeb: false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    Effect.runSync(Deferred.succeed(resumeSearch, undefined));
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await access.close();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });
  const registered = await fetch(`${base}/api/access/register`, {
    method: 'POST',
    headers: {
      origin,
      'content-type': 'application/json',
      'tailscale-user-login': 'owner@example.test',
    },
    body: JSON.stringify({ name: 'Owner', password: 'synthetic-password-123456' }),
  });
  assert.equal(registered.status, 200);
  const cookie = registered.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  await registered.body?.cancel();

  const until = async (predicate: () => boolean) => {
    const end = Date.now() + 8_000;
    while (!predicate()) {
      assert.ok(Date.now() < end, 'continuation check timed out');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const runsFor = (rootRunId: string) =>
    runtime.store.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE rootRunId=?').get(rootRunId)?.n;
  const submitMissing = async (name: string) => {
    const bot = runtime.createBot({
      name,
      instructions: 'Search.',
      provider: 'openai',
      model: 'gpt-4.1',
    });
    const chat = await runtime.desks.ensure(bot.id, 'owner');
    await runtime.submit(chat.id, `Search the web for ${name}`, randomUUID(), null, {
      source: 'owner',
      words: 'person',
      account: 'owner',
    });
    await until(() => runtime.store.latestRun(chat.id)?.status === 'completed');
    const root = runtime.store.latestRun(chat.id);
    assert.ok(root);
    return { bot, chat, root };
  };

  const blocked = await submitMissing('automatic-recovery');
  await runtime.webSearch.addKey('account:other', 'exa', EXA_KEY);
  assert.equal(runsFor(blocked.root.id), 1, 'another account cannot release the request');
  writeSearchPreference(runtime.store.db, 'owner', { strategy: 'priority', order: ['tavily'] });
  const keySave = new Request(`${base}/api/v1/web-search/key`, {
    method: 'POST',
    headers: { origin, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'exa', key: EXA_KEY }),
  });
  const saved = await fetch(keySave.clone());
  assert.equal(saved.status, 200);
  await saved.body?.cancel();
  assert.equal(runsFor(blocked.root.id), 1, 'explicit Tavily excludes connected personal Exa');
  writeSearchPreference(runtime.store.db, 'owner', null);
  const denyExa = runtime.policy.save({
    rule: {
      scope: 'bot',
      botId: blocked.bot.id,
      action: 'web_read',
      decision: 'deny',
      resource: 'exa',
    },
    expectedRevision: runtime.policy.revision,
  });
  await runtime.webSearch.addKey('owner', 'exa', EXA_KEY);
  assert.equal(
    runsFor(blocked.root.id),
    1,
    'a newly connected provider still needs current permission',
  );
  assert.equal(runtime.store.db.prepare('SELECT COUNT(*) AS n FROM capability_usage').get()?.n, 0);
  for (const { id, expiry } of [
    { id: 'expired-search-grant', expiry: Date.now() - 1 },
    { id: 'live-search-grant', expiry: Date.now() + 60_000 },
  ]) {
    runtime.store.db.prepare('INSERT INTO capabilities VALUES (?,?,?,?,?,?,?,?,?,?,NULL)').run(
      id,
      'owner',
      blocked.bot.id,
      'net.read',
      JSON.stringify({
        hosts: ['api.exa.ai'],
        methods: ['POST'],
        pathPrefix: '/search',
        allowQuery: true,
      }),
      'private',
      Date.now() - 1000,
      expiry,
      null,
      'owner',
    );
  }

  runtime.policy.revoke({
    id: denyExa.savedRuleId,
    expectedRevision: runtime.policy.revision,
  });
  const resumed = await fetch(keySave.clone());
  assert.equal(resumed.status, 200);
  await resumed.body?.cancel();
  assert.equal(
    runtime.store.db.prepare('SELECT COUNT(*) AS n FROM capability_usage').get()?.n,
    0,
    'readiness consumes no grant',
  );
  assert.equal(searches, 0);
  Effect.runSync(Deferred.succeed(resumeSearch, undefined));
  await until(
    () =>
      runsFor(blocked.root.id) === 2 &&
      runtime.store.latestRun(blocked.chat.id)?.status === 'completed',
  );
  await Promise.all([
    runtime.webSearch.addKey('owner', 'exa', EXA_KEY),
    runtime.webSearch.addKey('owner', 'exa', EXA_KEY),
  ]);
  assert.equal(runsFor(blocked.root.id), 2);
  const results = (await runtime.transcript(blocked.chat.id)).entries
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === 'toolResult');
  assert.match(JSON.stringify(results.at(-1)), /example.com\/exa/);
  assert.equal(searches, 1);
  assert.deepEqual(
    runtime.store.db
      .prepare('SELECT capabilityId,host,method FROM capability_usage')
      .all()
      .map((row) => ({ ...row })),
    [{ capabilityId: 'live-search-grant', host: 'api.exa.ai', method: 'POST' }],
  );

  runtime.webSearch.keys.remove('owner', 'exa');
  const reblocked = await submitMissing('lost-key-during-recovery');
  resumeSearch = Deferred.makeUnsafe<void>();
  await runtime.webSearch.addKey('owner', 'exa', EXA_KEY);
  runtime.webSearch.keys.remove('owner', 'exa');
  Effect.runSync(Deferred.succeed(resumeSearch, undefined));
  await until(
    () =>
      runsFor(reblocked.root.id) === 2 &&
      runtime.store.latestRun(reblocked.chat.id)?.status === 'completed',
  );
  assert.equal(
    runtime.store.db
      .prepare('SELECT COUNT(*) AS n FROM blocked_requests WHERE rootRunId=?')
      .get(reblocked.root.id)?.n,
    1,
    'a key lost before dispatch does not create a second recovery watch',
  );
  await runtime.webSearch.addKey('owner', 'exa', EXA_KEY);
  assert.equal(
    runsFor(reblocked.root.id),
    2,
    'later key saves cannot retry a recovered request again',
  );
  assert.equal(searches, 1);

  runtime.webSearch.keys.remove('owner', 'exa');
  const expired = await submitMissing('expired-recovery');
  runtime.store.db
    .prepare('UPDATE action_continuations SET deadline=? WHERE rootRunId=?')
    .run(Date.now() - 1, expired.root.id);
  const stopped = await submitMissing('stopped-recovery');
  await runtime.stop(stopped.chat.id);
  const lead = runtime.createBot({ name: 'BusinessBot', provider: 'openai', model: 'gpt-4.1' });
  const pa = runtime.createBot({ name: 'PA', provider: 'openai', model: 'gpt-4.1' });
  const desk = await runtime.desks.ensure(lead.id, 'owner');
  runtime.policy.save({
    rule: { scope: 'bot', botId: lead.id, action: 'web_read', resource: 'exa', decision: 'deny' },
    expectedRevision: runtime.policy.revision,
  });
  await runtime.submit(desk.id, 'delegate recovery', randomUUID(), null, {
    source: 'owner',
    words: 'person',
    account: 'owner',
  });
  await until(() => runtime.store.latestRun(desk.id)?.status === 'completed');
  const child = runtime.store
    .chats()
    .find((chat) => chat.parentId === desk.id && chat.botId === pa.id);
  assert.ok(child, 'the request reached the real delegated PA seam');
  const childRuns = runtime.store.db
    .prepare('SELECT COUNT(*) AS n FROM runs WHERE chatId=?')
    .get(child.id)?.n;
  assert.equal(
    runtime.store.db
      .prepare('SELECT COUNT(*) AS n FROM blocked_requests WHERE chatId=?')
      .get(child.id)?.n,
    0,
    'delegated work must not acquire an owner-only recovery',
  );
  await runtime.webSearch.addKey('owner', 'exa', EXA_KEY);
  assert.equal(runsFor(expired.root.id), 1);
  assert.equal(runsFor(stopped.root.id), 1);
  assert.equal(
    runtime.store.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE chatId=?').get(child.id)?.n,
    childRuns,
  );
  assert.equal(searches, 1, 'connecting Exa does not bypass expiry, Stop, or delegation');

  const tregOutcome = await runtime.webSearch.search('owner', {
    source: 'reddit',
    query: 'botroom',
  });
  assert.equal(tregOutcome.status, 'no_key');
  assert.equal(tregOutcome.reason, 'disabled');
});
