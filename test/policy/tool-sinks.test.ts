import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../server/store/index.ts';
import { Privacy } from '../../server/access/index.ts';
import {
  Policy,
  TOOL_SINKS,
  codeModeCallable,
  hasInteractiveApproval,
  initiativeAllows,
  toolCrossing,
  toolEffect,
  type ToolCallRequest,
} from '../../server/policy/index.ts';

test('TOOL_SINKS.web_search declares api.tavily.com and api.exa.ai while preserving Treg crossings', () => {
  const sink = TOOL_SINKS.web_search;
  assert.ok(sink);
  assert.equal(sink.sink, 'net.read');
  assert.equal(sink.dataClass, 'public');
  assert.ok(Array.isArray(sink.hosts));
  assert.ok(sink.hosts.includes('api.tavily.com'));
  assert.ok(sink.hosts.includes('api.exa.ai'));

  const publicCrossing = toolCrossing('web_search', { query: 'local weather station' });
  assert.ok(publicCrossing);
  assert.equal(publicCrossing.sink, 'net.read');
  assert.equal(publicCrossing.hasQuery, true);
  assert.deepEqual(publicCrossing.methods, ['GET']);
  assert.ok(publicCrossing.hosts?.includes('api.tavily.com'));
  assert.ok(publicCrossing.hosts?.includes('api.exa.ai'));

  const tregCrossing = toolCrossing('web_search', { query: 'coffee grinder', source: 'reddit' });
  assert.deepEqual(tregCrossing, {
    sink: 'net.read',
    hosts: ['treg.to'],
    methods: ['POST'],
    hasQuery: true,
  });
});

test('adding api.exa.ai to static search hosts preserves existing web_search effects and policy protections', (t) => {
  assert.deepEqual(toolEffect('web_search', { query: 'news' }), {
    action: 'web_read',
    resource: 'tavily',
  });
  assert.deepEqual(toolEffect('web_search', { query: 'news', source: 'reddit' }), {
    action: 'web_read',
    resource: 'treg',
  });
  assert.equal(codeModeCallable('web_search'), true);
  assert.equal(initiativeAllows('web_search'), true);
  assert.equal(hasInteractiveApproval('web_search'), false);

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
      trust: {
        labels: {
          integrity: 'untrusted',
          confidentiality: 'private',
          sources: [{ kind: 'calendar', id: 'c1', name: 'Calendar', at: 1 }],
        },
      },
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
