import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../server/store/index.ts';
import { Privacy } from '../../server/access/index.ts';
import { decideTrust, type RunLabels } from '../../server/trust/index.ts';
import {
  Policy,
  TOOL_SINKS,
  toolCrossing,
  toolEffect,
  type ToolCallRequest,
} from '../../server/policy/index.ts';

test('TOOL_SINKS.web_search keeps default Tavily hosts without unconditional Exa and preserves Treg crossings', () => {
  const sink = TOOL_SINKS.web_search;
  assert.ok(sink);
  assert.equal(sink.sink, 'net.read');
  assert.equal(sink.dataClass, 'public');
  assert.ok(Array.isArray(sink.hosts));
  assert.ok(sink.hosts.includes('api.tavily.com'));
  assert.equal(sink.hosts.includes('api.exa.ai'), false);

  const publicCrossing = toolCrossing('web_search', { query: 'local weather station' });
  assert.ok(publicCrossing);
  assert.equal(publicCrossing.sink, 'net.read');
  assert.equal(publicCrossing.hasQuery, true);
  assert.deepEqual(publicCrossing.methods, ['GET']);
  assert.ok(publicCrossing.hosts?.includes('api.tavily.com'));
  assert.equal(publicCrossing.hosts?.includes('api.exa.ai'), false);

  const tregCrossing = toolCrossing('web_search', { query: 'coffee grinder', source: 'reddit' });
  assert.deepEqual(tregCrossing, {
    sink: 'net.read',
    hosts: ['treg.to'],
    methods: ['POST'],
    hasQuery: true,
  });
});

test('default web_search preserves Tavily capability grants, host-scoped denies, approval destinations, and policy rules', (t) => {
  assert.deepEqual(toolEffect('web_search', { query: 'news' }), {
    action: 'web_read',
    resource: 'tavily',
  });
  assert.deepEqual(toolEffect('web_search', { query: 'news', source: 'reddit' }), {
    action: 'web_read',
    resource: 'treg',
  });

  const store = new Store(':memory:');
  t.after(() => store.close());
  const bot = store.createBot({
    name: 'Researcher',
    instructions: 'Help.',
    provider: 'test',
    model: 'test',
  });
  store.addChat('chat', bot.id, 'Search check');
  const privacy = new Privacy(store);
  privacy.recordBot(bot.id, 'owner');
  privacy.recordChat('chat', 'owner');
  const policy = new Policy(store);
  policy.owns = (account, id) => privacy.ownsBot(account, id ?? '');

  const crossing = toolCrossing('web_search', { query: 'public documentation' });
  assert.ok(crossing);

  const privateLabels: RunLabels = {
    integrity: 'untrusted',
    confidentiality: 'private',
    sources: [{ kind: 'calendar', id: 'c1', name: 'Calendar', at: 1 }],
  };

  const tavilyGrant = policy.grantCapability({
    account: 'owner',
    botId: bot.id,
    sink: 'net.read',
    dataClass: 'private',
    scope: { hosts: ['api.tavily.com'], methods: ['GET'], allowQuery: true },
    expiresAt: Date.now() + 86_400_000,
    createdBy: 'owner',
  });

  const granted = policy.decideCrossing(
    {
      id: null,
      chatId: 'chat',
      botId: bot.id,
      requester: 'owner',
      labels: JSON.stringify(privateLabels),
      untrusted: 1,
      unattended: 1,
    },
    crossing,
    [bot.id],
    null,
    null,
  );
  assert.equal(granted.decision, 'allow');
  assert.equal(granted.capabilityId, tavilyGrant.id);
  assert.equal(granted.destination, 'api.tavily.com');

  const hostDenied = decideTrust({
    action: { ...crossing, account: 'owner', botId: bot.id, lineage: [bot.id], now: Date.now() },
    labels: privateLabels,
    capabilities: [],
    rules: [
      {
        id: 'r-deny-tavily',
        sink: 'net.read',
        decision: 'deny',
        hosts: ['api.tavily.com'],
      },
    ],
    environment: { now: Date.now() },
  });
  assert.equal(hostDenied.decision, 'deny');
  assert.equal(hostDenied.ruleId, 'r-deny-tavily');

  let callIndex = 0;
  const decide = (changes: Partial<ToolCallRequest> = {}) =>
    policy.decideToolCall({
      name: 'web_search',
      args: { query: 'public documentation' },
      chatId: 'chat',
      botId: bot.id,
      account: 'owner',
      principals: [bot.id],
      rootRunId: 'root-search-1',
      requestKey: `search-${++callIndex}`,
      deadline: Date.now() + 60_000,
      trust: { labels: privateLabels },
      ...changes,
    });

  const nonSecret = decide();
  assert.ok(nonSecret);
  assert.equal(nonSecret.decision, 'allow');

  const secret = decide({
    trust: {
      labels: {
        integrity: 'untrusted',
        confidentiality: 'secret',
        sources: [{ kind: 'secret', id: 's1', name: 'Vault secret', at: 2 }],
      },
    },
  });
  assert.ok(secret);
  assert.equal(secret.decision, 'ask');
  assert.ok('card' in secret && secret.card);
  assert.equal(secret.card.payload.review?.destination, 'api.tavily.com');
  assert.equal(secret.card.payload.capabilityOffer, undefined);

  policy.save({
    rule: { scope: 'global', action: 'web_read', resource: 'tavily', decision: 'deny' },
    expectedRevision: policy.revision,
  });
  assert.equal(
    policy.decide(toolEffect('web_search', { query: 'blocked' }), [bot.id]).decision,
    'deny',
  );
});
