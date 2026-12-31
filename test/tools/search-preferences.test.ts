import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { WebSearch, type SearchRoutingPreferenceValue } from '../../contracts/index.ts';
import { parseWebSearch } from '../../contracts/generated/client.generated.mjs';
import { KEEP } from '../../server/store/table-classification.ts';
import { readSearchPreference, writeSearchPreference } from '../../server/tools/index.ts';

test('search preferences return null before any write and round-trip multi and single provider orders', () => {
  const db = new DatabaseSync(':memory:');
  assert.equal(readSearchPreference(db, 'owner'), null);

  const preferences: SearchRoutingPreferenceValue[] = [
    { strategy: 'blend', order: ['exa', 'tavily'] },
    { strategy: 'priority', order: ['exa'] },
    { strategy: 'blend', order: ['tavily'] },
  ];
  for (const preference of preferences) {
    assert.deepEqual(writeSearchPreference(db, 'owner', preference), preference);
    assert.deepEqual(readSearchPreference(db, 'owner'), preference);
  }

  assert.equal(writeSearchPreference(db, 'owner', null), null);
  assert.equal(readSearchPreference(db, 'owner'), null);
  db.close();
});

test('search preferences stay isolated by account and classify their table as KEEP', () => {
  const db = new DatabaseSync(':memory:');
  assert.ok('search_routing_preferences' in KEEP);

  writeSearchPreference(db, 'owner', { strategy: 'priority', order: ['exa'] });
  writeSearchPreference(db, 'account:member-1', {
    strategy: 'blend',
    order: ['tavily', 'exa'],
  });

  assert.deepEqual(readSearchPreference(db, 'owner'), {
    strategy: 'priority',
    order: ['exa'],
  });
  assert.deepEqual(readSearchPreference(db, 'account:member-1'), {
    strategy: 'blend',
    order: ['tavily', 'exa'],
  });
  assert.equal(readSearchPreference(db, 'account:member-2'), null);

  writeSearchPreference(db, 'owner', null);
  assert.equal(readSearchPreference(db, 'owner'), null);
  assert.deepEqual(readSearchPreference(db, 'account:member-1'), {
    strategy: 'blend',
    order: ['tavily', 'exa'],
  });
  db.close();
});

test('search preferences reject invalid accounts and fail safe on malformed rows', () => {
  const db = new DatabaseSync(':memory:');
  assert.equal(readSearchPreference(db, 'invalid-account'), null);
  assert.throws(() => writeSearchPreference(db, 'invalid-account', null), /Signed-in account/);

  writeSearchPreference(db, 'owner', { strategy: 'priority', order: ['tavily'] });
  db.prepare(
    'UPDATE search_routing_preferences SET provider_order = \'["exa","exa"]\' WHERE account = \'owner\'',
  ).run();
  assert.equal(readSearchPreference(db, 'owner'), null);

  db.prepare(
    "UPDATE search_routing_preferences SET provider_order = 'not-json' WHERE account = 'owner'",
  ).run();
  assert.equal(readSearchPreference(db, 'owner'), null);
  db.close();
});

test('WebSearch contract preserves Tavily fields and accepts optional exa and routing fields', () => {
  const sample = {
    treg: { connected: false, enabled: false, readable: null, last4: null },
    unknownHolds: [],
    provider: 'tavily',
    label: 'Tavily',
    storage: true,
    allowed: true,
    usingHouseholdKey: false,
    householdCanUse: true,
    connected: true,
    readable: true,
    last4: '1234',
    price: '1,000 free searches a month, then $8 per 1,000.',
    verification: 'remote',
    verificationNote: 'Checked with Tavily before saving.',
    setup: {
      keysUrl: 'https://app.tavily.com',
      linkLabel: 'Open app.tavily.com',
      steps: ['Open app.tavily.com'],
      cost: '1,000 free searches a month, then $8 per 1,000.',
    },
    exa: {
      provider: 'exa',
      label: 'Exa',
      storage: true,
      allowed: true,
      usingHouseholdKey: false,
      connected: true,
      readable: true,
      last4: '9876',
      price: '$10 in free monthly credits on Starter, then $7 per 1,000 Auto searches.',
      verification: 'first_use',
      verificationNote: 'Saved locally, checked on first use.',
      setup: {
        keysUrl: 'https://dashboard.exa.ai/api-keys',
        linkLabel: 'Open dashboard.exa.ai',
        steps: ['Create a regular API key'],
        cost: '$10 in free monthly credits on Starter, then $7 per 1,000 Auto searches.',
      },
      hostConfigured: false,
    },
    routing: {
      strategy: 'priority',
      order: ['exa'],
    },
    budget: {
      capMicros: null,
      spentMicros: 0,
      state: 'ok',
    },
  };
  const parsed = parseWebSearch(sample);
  assert.deepEqual(parsed.routing, { strategy: 'priority', order: ['exa'] });
  assert.equal(parsed.exa?.verification, 'first_use');
  assert.equal(parsed.exa?.hostConfigured, false);
  assert.equal(WebSearch.safeParse({ ...sample, routing: null, exa: undefined }).success, true);
  assert.equal(
    WebSearch.safeParse({
      ...sample,
      exa: { ...sample.exa, verification: 'unknown_mode' },
    }).success,
    false,
  );
});
