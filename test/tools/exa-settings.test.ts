import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { createAccess, SELF } from '../../server/access/index.ts';
import { createHttpServer } from '../../server/entry/http-server.ts';
import { createRuntime } from '../../server/runtime/compose.ts';
import { ExaSearch } from '../../server/tools/exa-search.ts';
import { HomeBackedSearch } from '../../server/tools/home-backed-search.ts';
import { searchProvider } from '../../server/tools/search-registry.ts';
import { WebSearch } from '../../server/tools/web-search.ts';
import { Credentials } from '../../server/vault/credentials.ts';
import { ProviderKeys } from '../../server/vault/provider-keys.ts';
import type { AddressInfo } from 'node:net';

const SECRET = 'test-secret-that-is-long-enough-1234';
const EXA_UUID_KEY = '12345678-1234-1234-1234-1234567890ab';
const EXA_SK_KEY = 'exa_sk_0123456789abcdef0123456789xy';
const EXA_MEMBER_KEY = 'exa_sk_fedcba9876543210fedcba9876mm';
const HOST_EXA_KEY = 'exa_sk_host_secret_key_9988776655zz';
const TAVILY_KEY = 'tvly-dev-fixtureKey0123456789';
const ORIGIN = 'http://localhost:4333';
const OWNER_LOGIN = 'owner@example.test';
const PASSWORD = 'only-a-test-password-9274';

function createFixture({
  secret = SECRET,
  hostExa = null,
}: {
  secret?: string | null;
  hostExa?: ExaSearch | null;
} = {}) {
  const db = new DatabaseSync(':memory:');
  const keys = new ProviderKeys(db, secret);
  const credentials = new Credentials({ db, keys });
  const calls: { url: string; auth: string }[] = [];
  const fetchImpl: typeof globalThis.fetch = async (url, init = {}) => {
    const headers = new Headers(init.headers);
    calls.push({ url: String(url), auth: headers.get('authorization') ?? '' });
    if (String(url).endsWith('/usage') && headers.get('authorization') === `Bearer ${TAVILY_KEY}`) {
      return Response.json({ key: { usage: 1, limit: 1000 } });
    }
    return new Response('{"error":"unauthorized"}', { status: 401 });
  };
  const search = hostExa
    ? new HomeBackedSearch({ keys, credentials, fetch: fetchImpl }, null, hostExa)
    : new WebSearch({ keys, credentials, fetch: fetchImpl });
  return { db, keys, credentials, calls, search };
}

function readCookies(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0] ?? '')
    .join('; ');
}

test('search settings preserves top-level Tavily fields and exposes additive Exa metadata with separate hostConfigured', () => {
  const spec = searchProvider('exa');
  assert.ok(spec);
  assert.equal(spec.id, 'exa');
  assert.equal(spec.label, 'Exa');
  assert.equal(spec.base, 'https://api.exa.ai');
  assert.equal(spec.keyVerification, 'first_use');
  assert.equal(spec.dpa, undefined);
  assert.equal(spec.storesResults, undefined);

  const plain = createFixture();
  const ownerView = plain.search.view('owner');
  assert.equal(ownerView.provider, 'tavily');
  assert.equal(ownerView.label, 'Tavily');
  assert.equal(ownerView.connected, false);
  assert.equal(ownerView.householdCanUse, true);
  assert.equal(ownerView.verification, 'remote');
  assert.ok(ownerView.budget);
  assert.ok(ownerView.treg);

  const exa = ownerView.exa;
  assert.ok(exa);
  assert.deepEqual(Object.keys(exa).sort(), [
    'allowed',
    'connected',
    'hostConfigured',
    'label',
    'last4',
    'price',
    'provider',
    'readable',
    'setup',
    'storage',
    'usingHouseholdKey',
    'verification',
    'verificationNote',
  ]);
  assert.equal(exa.provider, 'exa');
  assert.equal(exa.label, 'Exa');
  assert.equal(exa.storage, true);
  assert.equal(exa.allowed, true);
  assert.equal(exa.usingHouseholdKey, false);
  assert.equal('householdCanUse' in exa, false);
  assert.equal('budget' in exa, false);
  assert.equal('treg' in exa, false);
  assert.equal('unknownHolds' in exa, false);
  assert.equal(exa.connected, false);
  assert.equal(exa.readable, null);
  assert.equal(exa.last4, null);
  assert.equal(exa.hostConfigured, false);
  assert.equal(exa.verification, 'first_use');
  assert.match(exa.verificationNote, /saved locally, checked on first use/i);
  assert.ok(exa.setup.steps.some((step) => /saves it locally.*checks it on first use/i.test(step)));

  const hostBacked = createFixture({ hostExa: new ExaSearch({ apiKey: HOST_EXA_KEY }) });
  const hostView = hostBacked.search.view('owner');
  assert.ok(hostView.exa);
  assert.equal(hostView.exa.hostConfigured, true);
  assert.equal(hostView.exa.connected, false);
  assert.equal(hostView.exa.readable, null);
  assert.equal(hostView.exa.last4, null);
  const serialized = JSON.stringify(hostView);
  assert.equal(serialized.includes(HOST_EXA_KEY), false);
  assert.equal(serialized.includes(HOST_EXA_KEY.slice(-4)), false);
  assert.equal(serialized.includes('BOTROOM_EXA_API_KEY'), false);

  const withoutHostExa = new HomeBackedSearch(
    { keys: plain.keys, credentials: plain.credentials },
    null,
    null,
  );
  assert.equal(withoutHostExa.view('owner').exa?.hostConfigured, false);
});

test('Exa key add, replace, and remove run locally with zero probes, encrypt at rest, and invalidate only account Exa cache', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'botroom-exa-keys-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'app.sqlite');
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  const keys = new ProviderKeys(db, SECRET);
  const credentials = new Credentials({ db, keys });
  let fetchCalls = 0;
  const search = new HomeBackedSearch(
    {
      keys,
      credentials,
      fetch: async () => {
        fetchCalls++;
        throw new Error('unexpected remote probe');
      },
    },
    null,
    new ExaSearch({ apiKey: HOST_EXA_KEY }),
  );

  search.cache.set('owner\0exa\0q1', [{ url: 'https://example.test/1' }]);
  search.cache.set('owner\0tavily\0q1', [{ url: 'https://example.test/t' }]);
  search.cache.set('account:b\0exa\0q1', [{ url: 'https://example.test/b' }]);

  const added = await search.addKey('owner', 'exa', `  ${EXA_UUID_KEY}\n`);
  assert.equal(fetchCalls, 0);
  assert.equal(added.connected, false);
  assert.ok(added.exa);
  assert.equal(added.exa.connected, true);
  assert.equal(added.exa.readable, true);
  assert.equal(added.exa.last4, EXA_UUID_KEY.slice(-4));
  assert.equal(added.exa.hostConfigured, true);
  assert.equal(JSON.stringify(added).includes(EXA_UUID_KEY), false);
  assert.equal(keys.get('owner', 'exa'), EXA_UUID_KEY);
  assert.equal(search.cache.get('owner\0exa\0q1'), null);
  assert.ok(search.cache.get('owner\0tavily\0q1'));
  assert.ok(search.cache.get('account:b\0exa\0q1'));

  const firstKeyId = keys.keyId('owner', 'exa');
  search.cache.set('owner\0exa\0q2', [{ url: 'https://example.test/2' }]);
  const replaced = await search.addKey('owner', 'exa', EXA_SK_KEY);
  assert.equal(fetchCalls, 0);
  assert.notEqual(keys.keyId('owner', 'exa'), firstKeyId);
  assert.equal(keys.get('owner', 'exa'), EXA_SK_KEY);
  assert.ok(replaced.exa);
  assert.equal(replaced.exa.last4, EXA_SK_KEY.slice(-4));
  assert.equal(JSON.stringify(replaced).includes(EXA_SK_KEY), false);
  assert.equal(JSON.stringify(replaced).includes(EXA_UUID_KEY), false);
  assert.equal(search.cache.get('owner\0exa\0q2'), null);

  const sqliteBytes = await readFile(dbPath);
  assert.equal(sqliteBytes.includes(Buffer.from(EXA_SK_KEY)), false);
  assert.equal(sqliteBytes.includes(Buffer.from(EXA_SK_KEY.slice(0, 16))), false);

  search.cache.set('owner\0exa\0q3', [{ url: 'https://example.test/3' }]);
  const removed = search.removeKey('owner', 'exa');
  assert.equal(fetchCalls, 0);
  assert.equal(keys.keyId('owner', 'exa'), null);
  assert.equal(search.cache.get('owner\0exa\0q3'), null);
  assert.ok(search.cache.get('owner\0tavily\0q1'));
  assert.ok(search.cache.get('account:b\0exa\0q1'));
  assert.ok(removed.exa);
  assert.equal(removed.exa.connected, false);
  assert.equal(removed.exa.readable, null);
  assert.equal(removed.exa.last4, null);
  assert.equal(removed.exa.hostConfigured, true);

  const removedAgain = search.removeKey('owner', 'exa');
  assert.equal(removedAgain.exa?.connected, false);
});

test('Exa rejects admin keys, bogus keys, and missing storage without probing or echoing secrets', async () => {
  const f = createFixture();
  await f.search.addKey('owner', 'exa', EXA_SK_KEY);
  const savedKeyId = f.keys.keyId('owner', 'exa');

  const adminInputs = [
    'exa_sk_admin_0123456789abcdef',
    'EXA_SK_ADMIN_0123456789abcdef',
    '  exa_sk_admin_short  ',
  ];
  for (const input of adminInputs) {
    await assert.rejects(f.search.addKey('owner', 'exa', input), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Exa Admin key/);
      assert.equal(error.message.includes(input.trim()), false);
      assert.equal('code' in error ? error.code : undefined, 'bad_key');
      return true;
    });
  }

  const bogusInputs: unknown[] = [
    '',
    '   ',
    null,
    12345,
    'too-short-key',
    'x'.repeat(257),
    'exa key with spaces 12345',
    'exa_key_01234567\r\nx-injected: 1',
    'exa_key_01234567\x00nullbyte',
    'exa_key_01234567\twith_tab',
    'exa_key_01234567éunicode',
  ];
  for (const input of bogusInputs) {
    await assert.rejects(f.search.addKey('owner', 'exa', input), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal('code' in error ? error.code : undefined, 'bad_key');
      if (typeof input === 'string' && input.trim().length > 0) {
        assert.equal(error.message.includes(input.trim()), false);
      }
      return true;
    });
  }

  assert.equal(f.calls.length, 0);
  assert.equal(f.keys.keyId('owner', 'exa'), savedKeyId);
  assert.equal(f.keys.get('owner', 'exa'), EXA_SK_KEY);

  const noStorage = createFixture({ secret: null });
  assert.equal(noStorage.search.view('owner').exa?.storage, false);
  await assert.rejects(noStorage.search.addKey('owner', 'exa', EXA_SK_KEY), {
    status: 503,
    code: 'no_storage',
  });
});

test('Exa keeps accounts isolated, never enables household sharing, classifies unreadable keys, and leaves Tavily validation unchanged', async () => {
  const f = createFixture();
  await f.search.addKey('owner', 'exa', EXA_SK_KEY);

  assert.equal(f.credentials.shared('exa'), false);
  assert.throws(() => f.credentials.setShared('exa', true), /can’t be shared/);
  assert.deepEqual(f.credentials.forAccount('account:member', 'exa'), {
    credential: null,
    owner: SELF,
  });

  const memberBefore = f.search.view('account:member');
  assert.ok(memberBefore.exa);
  assert.equal(memberBefore.exa.connected, false);
  assert.equal(memberBefore.exa.readable, null);
  assert.equal(memberBefore.exa.last4, null);
  assert.equal(memberBefore.exa.usingHouseholdKey, false);
  assert.equal('householdCanUse' in memberBefore.exa, false);

  await f.search.addKey('account:member', 'exa', EXA_MEMBER_KEY);
  assert.equal(f.keys.get('owner', 'exa'), EXA_SK_KEY);
  assert.equal(f.keys.get('account:member', 'exa'), EXA_MEMBER_KEY);

  f.search.removeKey('account:member', 'exa');
  assert.equal(f.keys.get('owner', 'exa'), EXA_SK_KEY);
  assert.equal(f.keys.get('account:member', 'exa'), null);

  const rotatedKeys = new ProviderKeys(f.db, 'different-server-secret-that-rotates-9999');
  assert.throws(
    () => rotatedKeys.get('owner', 'exa'),
    (error: unknown) =>
      error instanceof Error &&
      error.message ===
        'Your saved Exa key can’t be read. Remove it and add it again in Settings → Tools → Web search.' &&
      !error.message.includes(EXA_SK_KEY),
  );
  const rotatedSearch = new WebSearch({ keys: rotatedKeys });
  assert.equal(rotatedSearch.view('owner').exa?.connected, true);
  assert.equal(rotatedSearch.view('owner').exa?.readable, false);
  assert.equal(rotatedSearch.view('owner').exa?.last4, EXA_SK_KEY.slice(-4));

  await assert.rejects(f.search.addKey('owner', 'tavily', 'tvly-wrongWrongWrong123'), {
    code: 'bad_key',
  });
  assert.equal(f.calls.length, 1);
  const savedTavily = await f.search.addKey('owner', 'tavily', TAVILY_KEY);
  assert.equal(f.calls.length, 2);
  assert.equal(savedTavily.connected, true);
  assert.equal(savedTavily.last4, TAVILY_KEY.slice(-4));
});

test('HTTP web-search settings routes manage Exa keys per account with session auth and no remote probe', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'botroom-exa-http-'));
  const models = createModels();
  models.setProvider(openaiProvider());
  let remoteCalls = 0;
  const runtime = await createRuntime(dir, {
    models,
    modelChoices: [{ provider: 'openai', id: 'gpt-4.1', name: 'Fixture' }],
    keySecret: SECRET,
  });
  const webSearch = new HomeBackedSearch(
    {
      keys: runtime.webSearch.keys,
      credentials: runtime.webSearch.credentials,
      costs: runtime.webSearch.costs,
      budgets: runtime.webSearch.budgets,
      periodStart: runtime.webSearch.periodStart,
      fetch: async () => {
        remoteCalls++;
        throw new Error('unexpected remote probe');
      },
    },
    null,
    new ExaSearch({ apiKey: HOST_EXA_KEY }),
  );
  const access = await createAccess({
    path: join(dir, 'access.sqlite'),
    origin: ORIGIN,
    secret: 'disposable-test-secret-0123456789abcdef',
    ownerLogin: OWNER_LOGIN,
  });
  const server = createHttpServer({ ...runtime, webSearch }, { access, publicOrigin: ORIGIN });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${(address satisfies AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await access.close();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const call = async (
    path: string,
    { json, auth = {} }: { json?: unknown; auth?: Record<string, string> } = {},
  ) => {
    const response = await fetch(baseUrl + path, {
      method: json === undefined ? 'GET' : 'POST',
      headers: {
        ...(json === undefined ? {} : { 'content-type': 'application/json', origin: ORIGIN }),
        ...auth,
      },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      raw: text,
      body: text ? JSON.parse(text) : null,
    };
  };

  const owner = {
    cookie: readCookies(
      await fetch(baseUrl + '/api/access/register', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: ORIGIN,
          'tailscale-user-login': OWNER_LOGIN,
        },
        body: JSON.stringify({ name: 'Alex', password: PASSWORD }),
      }),
    ),
  };
  const invite = await call('/api/access/invite', {
    json: { email: 'member@example.test' },
    auth: owner,
  });
  assert.equal(invite.status, 200);
  const member = {
    cookie: readCookies(
      await fetch(baseUrl + '/api/access/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({
          invite: new URL(String(invite.body.url)).hash.slice(8),
          name: 'Member',
          password: PASSWORD,
        }),
      }),
    ),
  };
  const tokenReply = await call('/api/v1/tokens', {
    json: { name: 'cli', scopes: ['read', 'chat'], bots: null, days: 7 },
    auth: owner,
  });
  assert.equal(tokenReply.status, 201);
  const personalToken = { authorization: `Bearer ${String(tokenReply.body.data.token)}` };

  assert.equal(
    (
      await call('/api/v1/web-search/key', {
        json: { provider: 'exa', key: EXA_SK_KEY },
        auth: personalToken,
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await call('/api/v1/web-search/key/remove', {
        json: { provider: 'exa' },
        auth: personalToken,
      })
    ).status,
    403,
  );

  const initial = await call('/api/v1/web-search', { auth: owner });
  assert.equal(initial.status, 200);
  assert.equal(initial.body.data.exa.hostConfigured, true);
  assert.equal(initial.body.data.exa.connected, false);
  assert.equal(initial.body.data.exa.readable, null);
  assert.equal(initial.body.data.exa.last4, null);
  assert.equal(initial.body.data.exa.verification, 'first_use');

  const adminSecret = 'exa_sk_admin_secret_0123456789';
  const adminRejected = await call('/api/v1/web-search/key', {
    json: { provider: 'exa', key: adminSecret },
    auth: owner,
  });
  assert.equal(adminRejected.status, 400);
  assert.equal(adminRejected.body.error.code, 'invalid_input');
  assert.equal(adminRejected.body.error.reason, 'bad_key');
  assert.equal(adminRejected.raw.includes(adminSecret), false);

  const bogusToggle = await call('/api/v1/web-search/key', {
    json: { provider: 'exa', enabled: true },
    auth: owner,
  });
  assert.equal(bogusToggle.status, 400);

  const saved = await call('/api/v1/web-search/key', {
    json: { provider: 'exa', key: EXA_SK_KEY },
    auth: owner,
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.data.exa.connected, true);
  assert.equal(saved.body.data.exa.readable, true);
  assert.equal(saved.body.data.exa.last4, EXA_SK_KEY.slice(-4));
  assert.equal(saved.body.data.exa.hostConfigured, true);
  assert.equal(saved.raw.includes(EXA_SK_KEY), false);

  const memberView = await call('/api/v1/web-search', { auth: member });
  assert.equal(memberView.status, 200);
  assert.equal(memberView.body.data.exa.connected, false);
  assert.equal(memberView.body.data.exa.usingHouseholdKey, false);
  assert.equal(memberView.body.data.exa.hostConfigured, true);

  const shareDenied = await call('/api/v1/household/sharing', {
    json: { service: 'exa', enabled: true },
    auth: owner,
  });
  assert.equal(shareDenied.status, 400);

  const memberSaved = await call('/api/v1/web-search/key', {
    json: { provider: 'exa', key: EXA_MEMBER_KEY },
    auth: member,
  });
  assert.equal(memberSaved.status, 200);
  assert.equal(memberSaved.body.data.exa.last4, EXA_MEMBER_KEY.slice(-4));

  const replaced = await call('/api/v1/web-search/key', {
    json: { provider: 'exa', key: EXA_UUID_KEY },
    auth: owner,
  });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.body.data.exa.last4, EXA_UUID_KEY.slice(-4));

  const removed = await call('/api/v1/web-search/key/remove', {
    json: { provider: 'exa' },
    auth: owner,
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.data.exa.connected, false);
  assert.equal(removed.body.data.exa.readable, null);
  assert.equal(removed.body.data.exa.last4, null);
  assert.equal(removed.body.data.exa.hostConfigured, true);

  const memberAfter = await call('/api/v1/web-search', { auth: member });
  assert.equal(memberAfter.body.data.exa.connected, true);
  assert.equal(memberAfter.body.data.exa.last4, EXA_MEMBER_KEY.slice(-4));
  assert.equal(remoteCalls, 0);
});
