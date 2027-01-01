import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { WebSearch, type SearchRoutingPreferenceValue } from '../../contracts/index.ts';
import { parseWebSearch } from '../../contracts/generated/client.generated.mjs';
import { accountKey, WORKSPACE_OWNER } from '../../server/access/index.ts';
import { KEEP } from '../../server/store/table-classification.ts';
import {
  SearchPreferenceError,
  readSearchPreference,
  writeSearchPreference,
} from '../../server/tools/index.ts';

test('search preferences return null before any write and round-trip multi and single provider orders', () => {
  const db = new DatabaseSync(':memory:');
  assert.equal(readSearchPreference(db, WORKSPACE_OWNER), null);

  const preferences: SearchRoutingPreferenceValue[] = [
    { strategy: 'blend', order: ['exa', 'tavily'] },
    { strategy: 'priority', order: ['exa'] },
    { strategy: 'blend', order: ['tavily'] },
  ];
  for (const preference of preferences) {
    assert.deepEqual(writeSearchPreference(db, WORKSPACE_OWNER, preference), preference);
    assert.deepEqual(readSearchPreference(db, WORKSPACE_OWNER), preference);
  }

  assert.equal(writeSearchPreference(db, WORKSPACE_OWNER, null), null);
  assert.equal(readSearchPreference(db, WORKSPACE_OWNER), null);
  db.close();
});

test('search preferences stay isolated by account and classify their table as KEEP', () => {
  const db = new DatabaseSync(':memory:');
  assert.ok('search_routing_preferences' in KEEP);

  const member1 = accountKey({ owner: false, accountId: 'member-1' });
  const member2 = accountKey({ owner: false, accountId: 'member-2' });

  writeSearchPreference(db, WORKSPACE_OWNER, { strategy: 'priority', order: ['exa'] });
  writeSearchPreference(db, member1, { strategy: 'blend', order: ['tavily', 'exa'] });

  assert.deepEqual(readSearchPreference(db, WORKSPACE_OWNER), {
    strategy: 'priority',
    order: ['exa'],
  });
  assert.deepEqual(readSearchPreference(db, member1), {
    strategy: 'blend',
    order: ['tavily', 'exa'],
  });
  assert.equal(readSearchPreference(db, member2), null);

  writeSearchPreference(db, WORKSPACE_OWNER, null);
  assert.equal(readSearchPreference(db, WORKSPACE_OWNER), null);
  assert.deepEqual(readSearchPreference(db, member1), {
    strategy: 'blend',
    order: ['tavily', 'exa'],
  });
  db.close();
});

test('search preferences fail closed on malformed stored rows without exposing raw values and recover on reset', () => {
  const db = new DatabaseSync(':memory:');
  const member = accountKey({ owner: false, accountId: 'member-safe' });

  for (const blank of ['', '   ', ' owner ']) {
    assert.throws(
      () => readSearchPreference(db, blank),
      (error: unknown) =>
        error instanceof SearchPreferenceError &&
        error.status === 400 &&
        error.code === 'invalid_account',
    );
    assert.throws(
      () => writeSearchPreference(db, blank, null),
      (error: unknown) =>
        error instanceof SearchPreferenceError &&
        error.status === 400 &&
        error.code === 'invalid_account',
    );
  }

  writeSearchPreference(db, WORKSPACE_OWNER, { strategy: 'priority', order: ['tavily'] });
  writeSearchPreference(db, member, { strategy: 'blend', order: ['exa'] });

  const malformedRows: readonly [string, string, string][] = [
    ['priority', 'not-json-RAW_SECRET_ORDER', 'RAW_SECRET_ORDER'],
    ['priority', '[]', '[]'],
    ['priority', '["exa","exa"]', 'exa'],
    ['priority', '["RAW_UNKNOWN_PROVIDER"]', 'RAW_UNKNOWN_PROVIDER'],
    ['priority', '{"provider":"tavily"}', 'tavily'],
    ['RAW_BAD_STRATEGY', '["tavily"]', 'RAW_BAD_STRATEGY'],
  ];
  db.exec('PRAGMA ignore_check_constraints = ON');
  for (const [strategy, rawOrder, sentinel] of malformedRows) {
    db.prepare(
      'UPDATE search_routing_preferences SET strategy = ?, provider_order = ? WHERE account = ?',
    ).run(strategy, rawOrder, WORKSPACE_OWNER);
    assert.throws(
      () => readSearchPreference(db, WORKSPACE_OWNER),
      (error: unknown) =>
        error instanceof SearchPreferenceError &&
        error.status === 503 &&
        error.code === 'corrupt_search_preference' &&
        !error.message.includes(sentinel),
    );
  }
  db.exec('PRAGMA ignore_check_constraints = OFF');
  assert.deepEqual(readSearchPreference(db, member), { strategy: 'blend', order: ['exa'] });

  assert.equal(writeSearchPreference(db, WORKSPACE_OWNER, null), null);
  assert.equal(readSearchPreference(db, WORKSPACE_OWNER), null);
  assert.deepEqual(readSearchPreference(db, member), { strategy: 'blend', order: ['exa'] });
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
    availability: {
      tavily: { status: 'unreadable' },
      exa: { status: 'available' },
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
  assert.deepEqual(parsed.availability, {
    tavily: { status: 'unreadable' },
    exa: { status: 'available' },
  });
  assert.equal(WebSearch.safeParse({ ...sample, routing: null, exa: undefined }).success, true);
  assert.equal(
    WebSearch.safeParse({
      ...sample,
      exa: { ...sample.exa, verification: 'unknown_mode' },
    }).success,
    false,
  );
  for (const availability of [
    { tavily: { status: 'inactive' }, exa: { status: 'available' } },
    { tavily: { status: 'missing' } },
    { tavily: { status: 'available', key: 'fixture-must-not-cross' }, exa: { status: 'missing' } },
  ]) {
    assert.equal(WebSearch.safeParse({ ...sample, availability }).success, false);
  }
});
