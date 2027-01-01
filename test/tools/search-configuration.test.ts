import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Effect, Exit, ManagedRuntime } from 'effect';
import { CORRUPT_SEARCH_PREFERENCE_CODE, SearchAvailability } from '../../contracts/index.ts';
import { WORKSPACE_OWNER } from '../../server/access/index.ts';
import { CostBudgets } from '../../server/spend/cost-budgets.ts';
import { Costs } from '../../server/spend/costs.ts';
import { HomeBackedSearch } from '../../server/tools/home-backed-search.ts';
import {
  SearchConfiguration,
  searchConfigurationLayer,
} from '../../server/tools/search-configuration.ts';
import { writeSearchPreference } from '../../server/tools/search-preferences.ts';
import { WebSearch } from '../../server/tools/web-search.ts';
import { Credentials } from '../../server/vault/credentials.ts';
import { ProviderKeys } from '../../server/vault/provider-keys.ts';

const SECRET = 'availability-test-secret-long-enough';
const TAVILY = 'tvly-dev-availabilityFixture123456';
const EXA = 'exa-dev-availabilityFixture123456';
const MEMBER = 'member-1';

function fixture(t: test.TestContext, { hostExa = false } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const keys = new ProviderKeys(db, SECRET, { now: () => 1 });
  const credentials = new Credentials({ db, keys });
  const costs = new Costs(db);
  const budgets = new CostBudgets(db);
  const fetch: typeof globalThis.fetch = async () => {
    assert.fail('Reading search configuration must not contact providers.');
  };
  const options = { keys, credentials, costs, budgets, fetch };
  const search = new HomeBackedSearch(options, null, hostExa ? { search: async () => null } : null);
  return { db, keys, credentials, costs, budgets, search, options };
}

test('settings expose effective availability without changing personal metadata, Treg, or budgets', (t) => {
  const f = fixture(t);
  f.keys.set(WORKSPACE_OWNER, 'tavily', TAVILY);
  f.keys.set(WORKSPACE_OWNER, 'exa', EXA);
  f.keys.set(MEMBER, 'treg', 'treg-fixture-only');
  f.search.setTregEnabled(MEMBER, true);
  f.budgets.setCap(MEMBER, 'web_search', 0.01);

  const view = f.search.view(MEMBER);
  assert.deepEqual(SearchAvailability.parse(view.availability), {
    tavily: { status: 'available' },
    exa: { status: 'missing' },
  });
  assert.equal(view.connected, false);
  assert.equal(view.readable, null);
  assert.equal(view.usingHouseholdKey, true);
  assert.equal(view.exa?.connected, false);
  assert.equal(view.exa?.hostConfigured, false);
  assert.equal(view.treg.enabled, true);
  assert.equal(view.budget.capMicros, 10_000);
  assert.equal(view.budget.spentMicros, 0);
  assert.deepEqual(view.unknownHolds, []);
  assert.ok(!JSON.stringify(view).includes(TAVILY));
  assert.ok(!JSON.stringify(view).includes(EXA));

  f.credentials.setShared('tavily', false);
  assert.equal(f.search.view(MEMBER).availability.tavily.status, 'missing');
  f.keys.set(MEMBER, 'tavily', TAVILY);
  assert.equal(f.search.view(MEMBER).availability.tavily.status, 'available');
  f.keys.remove(MEMBER, 'tavily');
  assert.equal(f.search.view(MEMBER).availability.tavily.status, 'missing');
  f.credentials.setShared('tavily', true);
  assert.equal(f.search.view(MEMBER).availability.tavily.status, 'available');
});

test('old personal Exa keys remain available and changes are visible without reconstructing the runtime', (t) => {
  const f = fixture(t);
  const base = new WebSearch(f.options);
  assert.deepEqual(base.view(MEMBER).availability, {
    tavily: { status: 'missing' },
    exa: { status: 'missing' },
  });
  f.keys.set(MEMBER, 'exa', EXA);
  assert.equal(base.view(MEMBER).availability.exa.status, 'available');
  assert.equal(base.view('member-2').availability.exa.status, 'missing');
  f.keys.remove(MEMBER, 'exa');
  assert.equal(base.view(MEMBER).availability.exa.status, 'missing');
});

test('unreadable personal and household keys are distinguished from missing, with personal precedence', (t) => {
  const f = fixture(t);
  f.keys.set(WORKSPACE_OWNER, 'tavily', TAVILY);
  f.keys.set(MEMBER, 'tavily', TAVILY);
  f.keys.set(MEMBER, 'exa', EXA);
  f.db.prepare('UPDATE provider_keys SET version = 0 WHERE account = ?').run(MEMBER);
  assert.deepEqual(f.search.view(MEMBER).availability, {
    tavily: { status: 'unreadable' },
    exa: { status: 'unreadable' },
  });
  f.keys.remove(MEMBER, 'tavily');
  assert.equal(f.search.view(MEMBER).availability.tavily.status, 'available');
  f.db.prepare('UPDATE provider_keys SET version = 0 WHERE account = ?').run(WORKSPACE_OWNER);
  const view = f.search.view(MEMBER);
  assert.equal(view.availability.tavily.status, 'unreadable');
  assert.equal(view.connected, false);
  assert.equal(view.usingHouseholdKey, true);
  const text = JSON.stringify(view);
  for (const secret of [TAVILY, EXA, SECRET]) assert.ok(!text.includes(secret));
});

test('host Exa makes Exa available with missing or unreadable personal storage', (t) => {
  const f = fixture(t, { hostExa: true });
  assert.equal(f.search.view(MEMBER).availability.exa.status, 'available');
  assert.equal(f.search.view(MEMBER).exa?.hostConfigured, true);
  f.keys.set(MEMBER, 'exa', EXA);
  f.db.prepare('UPDATE provider_keys SET version = 0 WHERE account = ?').run(MEMBER);
  const view = f.search.view(MEMBER);
  assert.equal(view.availability.exa.status, 'available');
  assert.equal(view.exa?.readable, false);
});

test('one configuration layer rereads per-account preferences and preserves corrupt recovery with safe typed errors', async (t) => {
  const f = fixture(t);
  const runtime = ManagedRuntime.make(
    searchConfigurationLayer({ db: f.db, credentials: f.credentials }),
  );
  t.after(() => runtime.dispose());
  const read = (account: string) =>
    runtime.runSyncExit(
      Effect.flatMap(SearchConfiguration, (configuration) => configuration.preference(account)),
    );
  assert.deepEqual(read(MEMBER), Exit.succeed(null));
  writeSearchPreference(f.db, MEMBER, { strategy: 'priority', order: ['exa'] });
  assert.deepEqual(read(MEMBER), Exit.succeed({ strategy: 'priority', order: ['exa'] }));
  assert.deepEqual(read(WORKSPACE_OWNER), Exit.succeed(null));
  writeSearchPreference(f.db, MEMBER, { strategy: 'blend', order: ['exa', 'tavily'] });
  assert.deepEqual(read(MEMBER), Exit.succeed({ strategy: 'blend', order: ['exa', 'tavily'] }));
  f.db
    .prepare('UPDATE search_routing_preferences SET provider_order = ? WHERE account = ?')
    .run('CORRUPT_CONFIGURATION_SENTINEL', MEMBER);
  const failed = await runtime.runPromise(
    Effect.flatMap(SearchConfiguration, (configuration) => configuration.preference(MEMBER)).pipe(
      Effect.flip,
    ),
  );
  assert.equal(failed._tag, 'SearchConfigurationError');
  assert.equal(failed.code, CORRUPT_SEARCH_PREFERENCE_CODE);
  assert.equal(failed.status, 503);
  assert.ok(!JSON.stringify(failed).includes('CORRUPT_CONFIGURATION_SENTINEL'));
  writeSearchPreference(f.db, MEMBER, null);
  assert.deepEqual(read(MEMBER), Exit.succeed(null));
});
