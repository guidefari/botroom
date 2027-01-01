import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { Privacy } from '../../server/access/index.ts';
import {
  Policy,
  TOOL_SINKS,
  attenuate,
  settleUnneededCards,
  toolEffect,
} from '../../server/policy/index.ts';
import type { PolicyCard, ToolCallRequest } from '../../server/policy/index.ts';
import { explicitRouteCrossing } from '../../server/policy/search-route.ts';
import { createRuntime } from '../../server/runtime/compose.ts';
import { Store } from '../../server/store/index.ts';
import { ensureSearchPreferencesTable, writeSearchPreference } from '../../server/tools/index.ts';
import { decideTrust } from '../../server/trust/index.ts';
import type { RunLabels } from '../../server/trust/index.ts';
import type { TestContext } from 'node:test';

const MAIL: RunLabels = {
  integrity: 'untrusted',
  confidentiality: 'private',
  sources: [{ kind: 'mail', id: 'm1', name: 'Mail', at: 1 }],
};

const SECRET: RunLabels = {
  integrity: 'untrusted',
  confidentiality: 'secret',
  sources: [{ kind: 'vault', id: 'v1', name: 'Vault secret', at: 2 }],
};

function createHarness(t: TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const parentBot = store.createBot({
    name: 'Lead',
    instructions: 'Coordinate.',
    provider: 'test',
    model: 'test',
  });
  const bot = store.createBot({
    name: 'Researcher',
    instructions: 'Search.',
    provider: 'test',
    model: 'test',
  });
  store.addChat('chat', bot.id, 'Search');
  store.addChat('member-chat', bot.id, 'Member Search');
  const privacy = new Privacy(store);
  privacy.recordBot(parentBot.id, 'owner');
  privacy.recordBot(bot.id, 'owner');
  privacy.recordChat('chat', 'owner');
  privacy.recordChat('member-chat', 'account:member');
  const policy = new Policy(store);
  policy.owns = (account, id) => (id ? privacy.ownsBot(account, id) : false);

  let seq = 0;
  const decide = (changes: Partial<ToolCallRequest> = {}) =>
    policy.decideToolCall({
      name: 'web_search',
      args: { query: 'local council hours' },
      chatId: 'chat',
      botId: bot.id,
      account: 'owner',
      principals: [bot.id],
      rootRunId: 'root-1',
      requestKey: `req-${++seq}`,
      deadline: Date.now() + 60_000,
      trust: { labels: MAIL, untrusted: true },
      ...changes,
    });

  const approve = (card: PolicyCard, decision: 'allow' | 'deny' = 'allow', account = 'owner') =>
    policy.decideCard({ id: card.id, fingerprint: card.fingerprint, decision }, account);

  const insertPostGrant = (host: string, account = 'owner') => {
    const id = `cap_${randomUUID()}`;
    const now = Date.now();
    store.db.prepare('INSERT INTO capabilities VALUES (?,?,?,?,?,?,?,?,?,?,NULL)').run(
      id,
      account,
      bot.id,
      'net.read',
      JSON.stringify({
        hosts: [host],
        methods: ['POST'],
        pathPrefix: '/search',
        allowQuery: true,
      }),
      'private',
      now,
      now + 86_400_000,
      null,
      account,
    );
    return id;
  };

  const usageCount = () => {
    const row = store.db.prepare('SELECT COUNT(*) AS n FROM capability_usage').get();
    return row && typeof row === 'object' && 'n' in row ? Number(row.n) : -1;
  };

  const auditCount = () => {
    const row = store.db.prepare('SELECT COUNT(*) AS n FROM egress_audit').get();
    return row && typeof row === 'object' && 'n' in row ? Number(row.n) : -1;
  };

  return {
    store,
    policy,
    bot,
    parentBot,
    decide,
    approve,
    insertPostGrant,
    usageCount,
    auditCount,
  };
}

test('explicit Exa-only secret search shows only api.exa.ai POST /search, ignores spoofed args, keeps TOOL_SINKS static, and preserves automatic and Treg', (t) => {
  const h = createHarness(t);
  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['exa'] });

  const staticSink = TOOL_SINKS.web_search;
  assert.ok(staticSink && Array.isArray(staticSink.hosts));
  assert.equal(staticSink.hosts.includes('api.exa.ai'), false);
  assert.equal(staticSink.hosts.includes('api.tavily.com'), true);

  const secretExa = h.decide({
    args: {
      query: 'policy check',
      provider: 'tavily',
      order: ['tavily'],
      preference: { strategy: 'priority', order: ['tavily'] },
    },
    trust: { labels: SECRET, untrusted: true },
  });
  assert.ok(secretExa && secretExa.decision === 'ask' && 'card' in secretExa && secretExa.card);
  const exaCard = secretExa.card;
  assert.equal(exaCard.payload.review?.destination, 'api.exa.ai');
  assert.deepEqual(exaCard.payload.crossing?.hosts, ['api.exa.ai']);
  assert.deepEqual(exaCard.payload.crossing?.methods, ['POST']);
  assert.equal(exaCard.payload.crossing?.path, '/search');
  assert.equal(exaCard.payload.crossing?.hasQuery, true);
  assert.equal(exaCard.payload.capabilityOffer, undefined);

  const helperAsk = h.decide({
    args: { query: 'policy check' },
    trust: { labels: SECRET, untrusted: true },
    cardless: true,
  });
  assert.ok(helperAsk && helperAsk.decision === 'ask');
  assert.equal('card' in helperAsk ? helperAsk.card : undefined, undefined);
  assert.equal('destination' in helperAsk ? helperAsk.destination : null, 'api.exa.ai');

  const approved = h.approve(exaCard);
  assert.equal(approved?.status, 'approved');

  const allowedOnce = h.decide({
    args: {
      query: 'policy check',
      provider: 'tavily',
      order: ['tavily'],
      preference: { strategy: 'priority', order: ['tavily'] },
    },
    trust: { labels: SECRET, untrusted: true },
  });
  assert.ok(allowedOnce && allowedOnce.decision === 'allow');
  assert.equal('cardId' in allowedOnce ? allowedOnce.cardId : null, exaCard.id);
  assert.equal('capabilityId' in allowedOnce ? allowedOnce.capabilityId : undefined, null);
  assert.equal(h.policy.card(exaCard.id)?.status, 'applied');

  const asksAgain = h.decide({
    args: {
      query: 'policy check',
      provider: 'tavily',
      order: ['tavily'],
      preference: { strategy: 'priority', order: ['tavily'] },
    },
    trust: { labels: SECRET, untrusted: true },
  });
  assert.equal(asksAgain?.decision, 'ask');

  const memberDefault = h.decide({
    chatId: 'member-chat',
    account: 'account:member',
    args: { query: 'member search', provider: 'exa', order: ['exa'] },
    trust: { labels: SECRET, untrusted: true },
  });
  assert.ok(
    memberDefault &&
      memberDefault.decision === 'ask' &&
      'card' in memberDefault &&
      memberDefault.card,
  );
  assert.equal(memberDefault.card.payload.review?.destination, 'api.tavily.com');
  assert.deepEqual(memberDefault.card.payload.crossing?.methods, ['GET']);
  assert.equal(memberDefault.card.payload.crossing?.path, undefined);

  const tregSecret = h.decide({
    args: { query: 'espresso grinder', source: 'reddit' },
    trust: { labels: SECRET, untrusted: true },
  });
  assert.ok(tregSecret && tregSecret.decision === 'ask' && 'card' in tregSecret && tregSecret.card);
  assert.equal(tregSecret.card.payload.review?.destination, 'treg.to');
  assert.deepEqual(tregSecret.card.payload.crossing?.hosts, ['treg.to']);
  assert.deepEqual(tregSecret.card.payload.crossing?.methods, ['POST']);
  assert.deepEqual(toolEffect('web_search', { query: 'espresso grinder', source: 'reddit' }), {
    action: 'web_read',
    resource: 'treg',
  });
});

test('stale cards and offers cannot be approved or spent after the explicit provider set changes', (t) => {
  const h = createHarness(t);

  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['tavily'] });
  const tavilyAsk = h.decide({ trust: { labels: SECRET, untrusted: true } });
  assert.ok(tavilyAsk && tavilyAsk.decision === 'ask' && 'card' in tavilyAsk && tavilyAsk.card);
  const tavilyCard = tavilyAsk.card;
  assert.equal(tavilyCard.payload.review?.destination, 'api.tavily.com');
  assert.deepEqual(tavilyCard.payload.crossing?.methods, ['POST']);
  assert.equal(tavilyCard.payload.crossing?.path, '/search');
  h.approve(tavilyCard);

  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['exa'] });
  const afterSwitchToExa = h.decide({ trust: { labels: SECRET, untrusted: true } });
  assert.ok(
    afterSwitchToExa &&
      afterSwitchToExa.decision === 'ask' &&
      'card' in afterSwitchToExa &&
      afterSwitchToExa.card,
  );
  assert.equal(h.policy.card(tavilyCard.id)?.status, 'invalidated');
  assert.notEqual(afterSwitchToExa.card.id, tavilyCard.id);
  assert.equal(afterSwitchToExa.card.payload.review?.destination, 'api.exa.ai');

  const pendingExaCard = afterSwitchToExa.card;
  writeSearchPreference(h.store.db, 'owner', { strategy: 'blend', order: ['exa', 'tavily'] });
  assert.throws(() => h.approve(pendingExaCard, 'allow'), /route changed/);
  assert.equal(h.policy.card(pendingExaCard.id)?.status, 'pending');
  assert.equal(h.approve(pendingExaCard, 'deny')?.status, 'denied');

  const bothAsk = h.decide({ trust: { labels: SECRET, untrusted: true } });
  assert.ok(bothAsk && bothAsk.decision === 'ask' && 'card' in bothAsk && bothAsk.card);
  const bothCard = bothAsk.card;
  assert.deepEqual(bothCard.payload.review?.destination, ['api.exa.ai', 'api.tavily.com']);
  assert.deepEqual(bothCard.payload.crossing?.hosts, ['api.exa.ai', 'api.tavily.com']);
  assert.deepEqual(bothCard.payload.crossing?.methods, ['POST']);
  assert.equal(bothCard.payload.crossing?.path, '/search');
  h.approve(bothCard);

  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['exa', 'tavily'] });
  const blendToPriority = h.decide({ trust: { labels: SECRET, untrusted: true } });
  assert.ok(
    blendToPriority &&
      blendToPriority.decision === 'ask' &&
      'card' in blendToPriority &&
      blendToPriority.card,
  );
  assert.equal(h.policy.card(bothCard.id)?.status, 'invalidated');
  assert.notEqual(blendToPriority.card.id, bothCard.id);

  const pendingPriority = blendToPriority.card;
  writeSearchPreference(h.store.db, 'owner', { strategy: 'blend', order: ['exa', 'tavily'] });
  assert.throws(() => h.approve(pendingPriority, 'allow'), /route changed/);
  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['exa', 'tavily'] });
  h.approve(pendingPriority);

  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['tavily', 'exa'] });
  const reorderedPriority = h.decide({ trust: { labels: SECRET, untrusted: true } });
  assert.ok(
    reorderedPriority &&
      reorderedPriority.decision === 'ask' &&
      'card' in reorderedPriority &&
      reorderedPriority.card,
  );
  assert.equal(h.policy.card(pendingPriority.id)?.status, 'invalidated');
  assert.deepEqual(reorderedPriority.card.payload.crossing?.hosts, [
    'api.tavily.com',
    'api.exa.ai',
  ]);
  h.approve(reorderedPriority.card);

  writeSearchPreference(h.store.db, 'owner', { strategy: 'blend', order: ['tavily', 'exa'] });
  const priorityToBlend = h.decide({ trust: { labels: SECRET, untrusted: true } });
  assert.ok(
    priorityToBlend &&
      priorityToBlend.decision === 'ask' &&
      'card' in priorityToBlend &&
      priorityToBlend.card,
  );
  assert.equal(h.policy.card(reorderedPriority.card.id)?.status, 'invalidated');

  const pendingBlend = priorityToBlend.card;
  writeSearchPreference(h.store.db, 'owner', { strategy: 'blend', order: ['exa', 'tavily'] });
  assert.throws(() => h.approve(pendingBlend, 'allow'), /route changed/);
  writeSearchPreference(h.store.db, 'owner', { strategy: 'blend', order: ['tavily', 'exa'] });
  h.approve(pendingBlend);

  writeSearchPreference(h.store.db, 'owner', null);
  const backToAuto = h.decide({ trust: { labels: SECRET, untrusted: true } });
  assert.ok(backToAuto && backToAuto.decision === 'ask' && 'card' in backToAuto && backToAuto.card);
  assert.equal(h.policy.card(pendingBlend.id)?.status, 'invalidated');
  assert.equal(backToAuto.card.payload.review?.destination, 'api.tavily.com');
  assert.deepEqual(backToAuto.card.payload.crossing?.methods, ['GET']);
  h.approve(backToAuto.card);

  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['tavily', 'exa'] });
  const autoToExplicit = h.decide({ trust: { labels: SECRET, untrusted: true } });
  assert.ok(
    autoToExplicit &&
      autoToExplicit.decision === 'ask' &&
      'card' in autoToExplicit &&
      autoToExplicit.card,
  );
  assert.equal(h.policy.card(backToAuto.card.id)?.status, 'invalidated');
  assert.deepEqual(autoToExplicit.card.payload.crossing?.methods, ['POST']);
  assert.equal(autoToExplicit.card.payload.crossing?.path, '/search');

  const forgedOfferCard: PolicyCard = {
    ...autoToExplicit.card,
    payload: {
      ...autoToExplicit.card.payload,
      capabilityOffer: {
        sink: 'net.read',
        scope: { hosts: ['api.tavily.com', 'api.exa.ai'], methods: ['GET'] },
        dataClass: 'private',
        expiry: '30d',
        expiries: ['30d'],
      },
    },
  };
  writeSearchPreference(h.store.db, 'owner', { strategy: 'blend', order: ['tavily', 'exa'] });
  assert.throws(() => h.policy.liveToolOffer(forgedOfferCard, 'owner'), /call changed/);
  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['exa', 'tavily'] });
  assert.throws(() => h.policy.liveToolOffer(forgedOfferCard, 'owner'), /call changed/);
});

test('explicit routes skip eager outer capability recording and never pass an unrecorded capabilityId, while default Tavily grants remain unchanged', (t) => {
  const h = createHarness(t);

  const defaultGrant = h.policy.grantCapability({
    account: 'owner',
    botId: h.bot.id,
    sink: 'net.read',
    dataClass: 'private',
    scope: { hosts: ['api.tavily.com'], methods: ['GET'], allowQuery: true },
    expiresAt: Date.now() + 86_400_000,
    createdBy: 'owner',
  });

  const automaticAllowed = h.decide();
  assert.ok(automaticAllowed && automaticAllowed.decision === 'allow');
  assert.equal(
    'capabilityId' in automaticAllowed ? automaticAllowed.capabilityId : undefined,
    defaultGrant.id,
  );
  assert.equal(h.usageCount(), 1);
  assert.equal(h.auditCount(), 1);

  h.insertPostGrant('api.exa.ai');
  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['exa'] });

  const explicitExaAllowed = h.decide();
  assert.ok(explicitExaAllowed && explicitExaAllowed.decision === 'allow');
  assert.equal(
    'capabilityId' in explicitExaAllowed ? explicitExaAllowed.capabilityId : undefined,
    null,
  );
  assert.equal(
    'destination' in explicitExaAllowed ? explicitExaAllowed.destination : null,
    'api.exa.ai',
  );
  assert.equal(h.usageCount(), 1);
  assert.equal(h.auditCount(), 1);

  h.insertPostGrant('api.tavily.com');
  writeSearchPreference(h.store.db, 'owner', { strategy: 'blend', order: ['tavily', 'exa'] });
  const explicitBothAllowed = h.decide();
  assert.ok(explicitBothAllowed && explicitBothAllowed.decision === 'allow');
  assert.equal(
    'capabilityId' in explicitBothAllowed ? explicitBothAllowed.capabilityId : undefined,
    null,
  );
  assert.deepEqual('destination' in explicitBothAllowed ? explicitBothAllowed.destination : null, [
    'api.tavily.com',
    'api.exa.ai',
  ]);
  assert.equal(h.usageCount(), 1);
  assert.equal(h.auditCount(), 1);
});

test('per-provider denies isolate single-provider routes, block two-provider routes without hosts.every bypass, preserve generic denies, and fail closed on corrupt preferences', (t) => {
  const h = createHarness(t);

  const denyRule = (resource?: string, botId?: string) =>
    h.policy.save({
      rule: {
        scope: botId ? 'bot' : 'global',
        ...(botId ? { botId } : {}),
        action: 'web_read',
        ...(resource ? { resource } : {}),
        decision: 'deny',
      },
      expectedRevision: h.policy.revision,
    }).savedRuleId;

  const insertAskRule = (resource: string, botId?: string) => {
    const id = `ask-${randomUUID()}`;
    const rule = {
      scope: botId ? 'bot' : 'global',
      ...(botId ? { botId } : {}),
      action: 'web_read',
      resource,
      decision: 'ask',
    };
    h.store.db.prepare('INSERT INTO policy_rules VALUES (?,?,?)').run(id, JSON.stringify(rule), 1);
    return id;
  };

  const deleteRawRule = (id: string) => {
    h.store.db.prepare('DELETE FROM policy_rules WHERE id=?').run(id);
  };

  const revokeRule = (id: string) => h.policy.revoke({ id, expectedRevision: h.policy.revision });

  const delegate = (tag: string) =>
    attenuate(
      { policy: h.policy, owns: () => true },
      {
        runId: `run-${tag}`,
        rootRunId: `root-${tag}`,
        account: 'owner',
        botId: h.parentBot.id,
        principals: [h.parentBot.id],
        tools: ['web_search', 'datetime'],
      },
      { kind: 'teammate', childBotId: h.bot.id },
    );

  const tavilyDeny = denyRule('tavily');

  const autoDelegatedUnderDeny = delegate('auto-deny');
  assert.equal(Object.hasOwn(autoDelegatedUnderDeny.tools, 'web_search'), false);
  assert.equal(h.decide({ principals: autoDelegatedUnderDeny.principals })?.decision, 'deny');

  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['exa'] });
  const exaDelegatedUnderTavilyDeny = delegate('exa-tavily-deny');
  assert.equal(exaDelegatedUnderTavilyDeny.tools.web_search, 'allow');
  assert.equal(h.decide({ principals: exaDelegatedUnderTavilyDeny.principals })?.decision, 'allow');

  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['tavily', 'exa'] });
  assert.equal(Object.hasOwn(delegate('two-tavily-deny').tools, 'web_search'), false);
  assert.equal(h.decide({ principals: [h.parentBot.id, h.bot.id] })?.decision, 'deny');

  writeSearchPreference(h.store.db, 'owner', { strategy: 'blend', order: ['exa', 'tavily'] });
  assert.equal(h.decide({ principals: [h.parentBot.id, h.bot.id] })?.decision, 'deny');

  revokeRule(tavilyDeny);

  writeSearchPreference(h.store.db, 'owner', null);
  const tavilyAskId = insertAskRule('tavily');
  assert.equal(delegate('auto-ask').tools.web_search, 'ask');
  const autoAskDecision = h.decide();
  assert.equal(autoAskDecision?.decision, 'ask');
  assert.equal(
    autoAskDecision && 'card' in autoAskDecision ? autoAskDecision.card : undefined,
    undefined,
  );

  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['exa'] });
  assert.equal(delegate('exa-tavily-ask').tools.web_search, 'allow');
  assert.equal(h.decide()?.decision, 'allow');

  const exaDenyWithTavilyAsk = denyRule('exa');
  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['tavily', 'exa'] });
  assert.equal(h.decide()?.decision, 'deny');
  assert.equal(Object.hasOwn(delegate('ask-plus-deny').tools, 'web_search'), false);
  revokeRule(exaDenyWithTavilyAsk);
  deleteRawRule(tavilyAskId);

  const tavilyHostDeny = denyRule('api.tavily.com');
  writeSearchPreference(h.store.db, 'owner', { strategy: 'blend', order: ['exa', 'tavily'] });
  assert.equal(h.decide()?.decision, 'deny');
  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['exa'] });
  assert.equal(h.decide()?.decision, 'allow');
  revokeRule(tavilyHostDeny);

  const singleHostDenied = decideTrust({
    action: {
      ...explicitRouteCrossing(['api.tavily.com'], 'root-1'),
      account: 'owner',
      botId: h.bot.id,
      lineage: [h.bot.id],
      now: Date.now(),
    },
    labels: MAIL,
    capabilities: [],
    rules: [
      {
        id: 'deny-single-host-tavily',
        sink: 'net.read',
        decision: 'deny',
        hosts: ['api.tavily.com'],
      },
    ],
    environment: { now: Date.now() },
  });
  assert.equal(singleHostDenied.decision, 'deny');
  assert.equal(singleHostDenied.ruleId, 'deny-single-host-tavily');

  const exaHostDeny = denyRule('api.exa.ai', h.parentBot.id);
  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['tavily'] });
  assert.equal(delegate('tavily-exa-deny').tools.web_search, 'allow');
  assert.equal(h.decide({ principals: [h.parentBot.id, h.bot.id] })?.decision, 'allow');
  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['exa'] });
  assert.equal(Object.hasOwn(delegate('exa-exa-deny').tools, 'web_search'), false);
  assert.equal(h.decide({ principals: [h.parentBot.id, h.bot.id] })?.decision, 'deny');
  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['tavily', 'exa'] });
  assert.equal(h.decide({ principals: [h.parentBot.id, h.bot.id] })?.decision, 'deny');
  revokeRule(exaHostDeny);

  const genericDeny = denyRule();
  assert.equal(Object.hasOwn(delegate('generic-deny').tools, 'web_search'), false);
  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['exa'] });
  assert.equal(h.decide()?.decision, 'deny');
  revokeRule(genericDeny);

  ensureSearchPreferencesTable(h.store.db);
  h.store.db
    .prepare(
      'INSERT INTO search_routing_preferences(account, strategy, provider_order, updated) VALUES (?, ?, ?, ?) ON CONFLICT(account) DO UPDATE SET provider_order = excluded.provider_order',
    )
    .run('owner', 'priority', 'not-valid-json', Date.now());
  assert.equal(Object.hasOwn(delegate('corrupt').tools, 'web_search'), false);
  assert.equal(h.decide()?.decision, 'deny');
  assert.equal(h.decide({ args: { query: 'coffee', source: 'reddit' } })?.decision, 'allow');
  assert.equal(
    h.decide({ name: 'web_read', args: { url: 'https://example.com/' } })?.decision,
    'ask',
  );
  assert.equal(h.usageCount(), 0);
  assert.equal(h.auditCount(), 0);
});

test('settleUnneededCards respects per-provider denies, explicit routes, generic denies, and corrupt preferences', (t) => {
  const h = createHarness(t);

  const openSearchCard = () =>
    h.policy.request({
      chatId: 'chat',
      requestKey: `recheck-${randomUUID()}`,
      deadline: Date.now() + 60_000,
      payload: {
        kind: 'tool',
        tool: 'web_search',
        args: { query: 'local library' },
        exact: 'recheck-exact',
        rootRunId: 'root-1',
        account: 'owner',
        botId: h.bot.id,
        principals: [h.bot.id],
        review: { reason: 'old', flagged: [], destination: 'api.exa.ai' },
      },
    });

  const trustOf = () => ({ labels: MAIL, untrusted: true, unattended: true, initiative: true });

  const tavilyDeny = h.policy.save({
    rule: { scope: 'global', action: 'web_read', resource: 'tavily', decision: 'deny' },
    expectedRevision: h.policy.revision,
  }).savedRuleId;

  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['tavily', 'exa'] });
  const blockedTwoProvider = openSearchCard();
  assert.deepEqual(settleUnneededCards(h.policy, { createdBefore: Date.now() + 10, trustOf }), []);
  assert.equal(h.policy.card(blockedTwoProvider.id)?.status, 'pending');

  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['exa'] });
  assert.deepEqual(settleUnneededCards(h.policy, { createdBefore: Date.now() + 10, trustOf }), [
    blockedTwoProvider.id,
  ]);
  assert.equal(h.policy.card(blockedTwoProvider.id)?.status, 'invalidated');

  const exaDeny = h.policy.save({
    rule: { scope: 'global', action: 'web_read', resource: 'exa', decision: 'deny' },
    expectedRevision: h.policy.revision,
  }).savedRuleId;
  const blockedExa = openSearchCard();
  assert.deepEqual(settleUnneededCards(h.policy, { createdBefore: Date.now() + 10, trustOf }), []);

  h.policy.revoke({ id: tavilyDeny, expectedRevision: h.policy.revision });
  writeSearchPreference(h.store.db, 'owner', { strategy: 'priority', order: ['tavily'] });
  const tavilyRecheck = openSearchCard();
  assert.deepEqual(settleUnneededCards(h.policy, { createdBefore: Date.now() + 10, trustOf }), [
    tavilyRecheck.id,
  ]);
  assert.equal(h.policy.card(blockedExa.id)?.status, 'invalidated');

  h.policy.revoke({ id: exaDeny, expectedRevision: h.policy.revision });
  const genericDeny = h.policy.save({
    rule: { scope: 'global', action: 'web_read', decision: 'deny' },
    expectedRevision: h.policy.revision,
  }).savedRuleId;
  const blockedGeneric = openSearchCard();
  assert.deepEqual(settleUnneededCards(h.policy, { createdBefore: Date.now() + 10, trustOf }), []);
  h.policy.revoke({ id: genericDeny, expectedRevision: h.policy.revision });
  assert.equal(h.policy.card(blockedGeneric.id)?.status, 'invalidated');

  ensureSearchPreferencesTable(h.store.db);
  h.store.db
    .prepare(
      'INSERT INTO search_routing_preferences(account, strategy, provider_order, updated) VALUES (?, ?, ?, ?) ON CONFLICT(account) DO UPDATE SET provider_order = excluded.provider_order',
    )
    .run('owner', 'priority', '{bad', Date.now());
  const blockedCorrupt = openSearchCard();
  assert.deepEqual(settleUnneededCards(h.policy, { createdBefore: Date.now() + 10, trustOf }), []);
  assert.equal(h.policy.card(blockedCorrupt.id)?.status, 'pending');
});

test('through tool-wrapper-execute: Tavily deny permits connected Automatic and explicit Exa-only but blocks missing-key Automatic and Tavily-only searches', async (t) => {
  const results: string[] = [];
  const providerCalls: string[] = [];
  const models = createModels();
  models.setProvider(openaiProvider());
  models.streamSimple = (model, context) => {
    const last = context.messages.findLastIndex((entry) => entry.role === 'user');
    const prior = context.messages.slice(last + 1).filter((entry) => entry.role === 'toolResult');
    if (prior.length) {
      results.push(JSON.stringify(prior.at(-1)?.content));
    }
    const content: AssistantMessage['content'] =
      prior.length === 0
        ? [
            {
              type: 'toolCall',
              id: randomUUID(),
              name: 'web_search',
              arguments: { query: 'local market' },
            },
          ]
        : [{ type: 'text', text: 'Done.' }];
    const stopReason = prior.length === 0 ? 'toolUse' : 'stop';
    const message: AssistantMessage & { stopReason: 'toolUse' | 'stop' } = {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      content,
      stopReason,
      timestamp: Date.now(),
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: message.stopReason, message });
      stream.end(message);
    });
    return stream;
  };

  const dir = await mkdtemp(join(tmpdir(), 'botroom-search-approvals-'));
  const runtime = await createRuntime(dir, {
    models,
    modelChoices: [{ provider: 'openai', id: 'gpt-4.1', name: 'Scripted' }],
    keySecret: 'test-secret-that-is-long-enough-1234',
    webSearch: {
      fetch: async (input) => {
        providerCalls.push(String(input));
        return new Response(
          JSON.stringify({
            results: [{ title: 'Market', url: 'https://example.com/market', content: 'Open' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    },
  });
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const bot = runtime.createBot({ name: 'Scout' });
  const runSearch = async () => {
    results.length = 0;
    const chat = await runtime.createChat(bot.id);
    await (
      await runtime.submit(chat.id, 'Find local market hours', randomUUID(), null, {
        source: 'owner',
        words: 'person',
        account: 'owner',
      })
    ).wait(ctx);
    return results[0] ?? '';
  };

  const deniedTavily = runtime.policy.save({
    rule: { scope: 'global', action: 'web_read', resource: 'tavily', decision: 'deny' },
    expectedRevision: runtime.policy.revision,
  });

  const autoDenied = await runSearch();
  assert.match(autoDenied, /Policy deny/);
  assert.match(autoDenied, /api\.tavily\.com/);
  runtime.webSearch.keys.set('owner', 'exa', 'exa-dev-automaticRuntimeFixture0123456789');
  const automaticExa = await runSearch();
  assert.doesNotMatch(automaticExa, /Policy deny/);
  assert.match(automaticExa, /Market/);
  assert.deepEqual(providerCalls, ['https://api.exa.ai/search']);

  writeSearchPreference(runtime.store.db, 'owner', { strategy: 'priority', order: ['exa'] });
  const exaAllowed = await runSearch();
  assert.doesNotMatch(exaAllowed, /Policy deny/);

  writeSearchPreference(runtime.store.db, 'owner', { strategy: 'priority', order: ['tavily'] });
  const tavilyDenied = await runSearch();
  assert.match(tavilyDenied, /Policy deny/);
  assert.match(tavilyDenied, /api\.tavily\.com/);
  runtime.policy.revoke({
    id: deniedTavily.savedRuleId,
    expectedRevision: runtime.policy.revision,
  });
  runtime.webSearch.keys.remove('owner', 'exa');
  runtime.webSearch.keys.set('owner', 'tavily', 'tvly-dev-legacyRuntimeFixture0123456789');
  writeSearchPreference(runtime.store.db, 'owner', null);
  for (const method of ['GET', 'POST']) {
    runtime.store.db
      .prepare('INSERT INTO capabilities VALUES (?,?,?,?,?,?,?,?,?,?,NULL)')
      .run(
        `runtime-${method}`,
        'owner',
        bot.id,
        'net.read',
        JSON.stringify({ hosts: ['api.tavily.com'], methods: [method], allowQuery: true }),
        'private',
        Date.now(),
        Date.now() + 60_000,
        null,
        'owner',
      );
  }
  assert.match(await runSearch(), /Market/);
  assert.deepEqual(providerCalls, ['https://api.exa.ai/search', 'https://api.tavily.com/search']);
  assert.equal(
    runtime.store.db
      .prepare('SELECT COUNT(*) AS n FROM capability_usage WHERE capabilityId=?')
      .get('runtime-GET')?.n,
    1,
  );
  assert.equal(
    runtime.store.db
      .prepare('SELECT COUNT(*) AS n FROM capability_usage WHERE capabilityId=?')
      .get('runtime-POST')?.n,
    0,
  );
});
