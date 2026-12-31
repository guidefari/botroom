import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOutsideServices } from '../../contracts/schemas/outside-services.ts';
import { SERVICES } from '../../server/policy/outside-services-catalog.ts';
import { outsideServicesView, type ServicesRuntime } from '../../server/policy/index.ts';

function stubRuntime(
  connection: { effectiveMode?: string; origin?: string; origins?: string[] } = {
    effectiveMode: 'local',
    origin: 'http://localhost:4310',
    origins: ['http://localhost:4310'],
  },
): ServicesRuntime {
  return {
    subscriptions: { status: () => ({ connected: false }) },
    openrouter: {
      status: () => ({ connected: false }),
      rankings: { status: () => ({ key: { connected: false } }) },
    },
    customProviders: { status: () => ({ providers: [] }) },
    voice: { keyStatus: () => ({ connected: false }) },
    webSearch: { hasKey: () => false },
    credentials: { shared: () => false, owner: 'owner' },
    appConnections: { view: () => ({ apps: [] }) },
    homeAssistant: { view: () => ({ connected: false }) },
    cloud: { manager: { enabled: false } },
    connections: { inspect: () => connection },
    push: { devices: () => [] },
    devices: { list: () => ({ devices: [] }) },
  };
}

test('outsideServicesView defaults to generic hosting without claiming Hostinger, Cloudflare, Tailscale, or Caddy', () => {
  const view = outsideServicesView(stubRuntime(), 'owner', { isOwner: true }, {});
  const host = view.services.find((s) => s.id === 'server-host');
  assert.equal(host?.name, 'Your server host');
  assert.equal(host?.state, 'host');
  assert.equal(
    view.services.some((s) => /hostinger|cloudflare/i.test(s.name)),
    false,
  );
  assert.equal(view.services.find((s) => s.id === 'tailscale')?.state, 'off');
  assert.equal(view.services.find((s) => s.id === 'letsencrypt')?.state, 'off');
  assert.equal(
    view.technologies.some((t) => t.name === 'Caddy'),
    false,
  );
  assert.equal(
    view.services.some((s) => (s.privacy.url ?? '').includes('/en-gb/')),
    false,
  );
});

test('outsideServicesView derives Tailscale, HTTPS TLS, Caddy, and configured host/DNS disclosures from runtime and env', () => {
  const httpsView = outsideServicesView(
    stubRuntime({
      effectiveMode: 'https',
      origin: 'https://botroom.example.com',
      origins: ['https://botroom.example.com'],
    }),
    'owner',
    { isOwner: true },
    {
      BOTROOM_HOST_PROVIDER: 'Hetzner',
      BOTROOM_HOST_PRIVACY_URL: 'https://www.hetzner.com/legal/privacy-policy',
      BOTROOM_DNS_PROVIDER: 'Cloudflare',
      BOTROOM_DNS_DPA_URL: 'https://www.cloudflare.com/cloudflare-customer-dpa/',
    },
  );
  assert.equal(httpsView.services.find((s) => s.id === 'server-host')?.name, 'Hetzner');
  assert.equal(
    httpsView.services.find((s) => s.id === 'server-host')?.privacy.url,
    'https://www.hetzner.com/legal/privacy-policy',
  );
  assert.equal(httpsView.services.find((s) => s.id === 'dns-provider')?.name, 'Cloudflare');
  assert.equal(httpsView.services.find((s) => s.id === 'letsencrypt')?.state, 'host');
  assert.equal(httpsView.services.find((s) => s.id === 'tailscale')?.state, 'off');
  assert.equal(
    httpsView.technologies.some((t) => t.name === 'Caddy'),
    true,
  );

  const tsView = outsideServicesView(
    stubRuntime({
      effectiveMode: 'tailscale',
      origin: 'https://box.tailnet.ts.net:8443',
      origins: ['https://box.tailnet.ts.net:8443'],
    }),
    'owner',
    { isOwner: true },
    {},
  );
  assert.equal(tsView.services.find((s) => s.id === 'tailscale')?.state, 'host');
  assert.equal(tsView.services.find((s) => s.id === 'letsencrypt')?.state, 'host');
  assert.equal(
    tsView.technologies.some((t) => t.name === 'Caddy'),
    false,
  );
});

test('the sharing notice names the account’s providers without exposing connection details', () => {
  const runtime = stubRuntime();
  const provider = {
    name: 'Travel service',
    baseUrl: 'https://private.example.org',
    key: 'secret',
  };
  const read = () =>
    outsideServicesView(runtime, 'member', { isOwner: false }, {}).services.find(
      (service) => service.id === 'custom-providers',
    );
  assert.equal(read()?.state, 'off');
  runtime.customProviders.status = (account) => ({
    providers: account === 'member' ? [provider, { name: 'Local replies' }] : [],
  });
  const active = read();
  assert.equal(active?.state, 'on');
  assert.equal(active?.name, 'Travel service, Local replies');
  assert.doesNotMatch(JSON.stringify(active), /private\.example\.org|secret/);
  runtime.customProviders.status = () => {
    throw new Error('Unavailable');
  };
  const missing = read();
  assert.equal(missing?.state, 'unknown');
  assert.equal(missing?.name, 'Model providers you add');
});

test('outsideServicesView discloses Exa alongside Tavily and Treg with substantiated facts and valid contract shape', () => {
  const view = outsideServicesView(stubRuntime(), 'owner', { isOwner: true }, {});
  const parsed = parseOutsideServices(view);
  const searchServices = parsed.services.filter((service) => service.group === 'search');
  const ids = searchServices.map((service) => service.id);
  assert.deepEqual(ids, ['treg', 'tavily', 'exa', 'firecrawl']);

  const exa = searchServices.find((service) => service.id === 'exa');
  assert.ok(exa);
  assert.equal(exa.name, 'Exa');
  assert.equal(exa.state, 'off');
  assert.equal(exa.accounts, 'everyone');
  assert.equal(exa.privacy.url, 'https://exa.ai/privacy-policy');
  assert.equal(exa.dpa.url, null);
  assert.equal(exa.dpa.infoUrl, 'https://trust.exa.ai');
  assert.match(exa.purpose, /account or the server host/i);
  assert.match(exa.purpose, /fallback|blended/i);
  assert.match(exa.receives, /search words/i);
  assert.match(exa.receives, /does not send queries until a search runs/i);
  assert.match(exa.receives, /per-account.*not shared/i);
  assert.match(exa.receives, /\$10.*\$7 per 1,000/i);
  assert.match(exa.receives, /improve and train/i);
  assert.match(exa.receives, /Zero Data Retention requires Growth or Enterprise/i);
  assert.doesNotMatch(exa.receives, /\b\d+\s*days?\b/i);
  assert.equal('hosts' in exa, false);

  const catalogById = new Map(SERVICES.map((service) => [service.id, service]));
  assert.deepEqual(catalogById.get('exa')?.hosts, ['api.exa.ai']);
  assert.deepEqual(catalogById.get('tavily')?.hosts, ['api.tavily.com']);
  assert.deepEqual(catalogById.get('treg')?.hosts, ['treg.to']);
});

test('outsideServicesView derives Exa and Tavily readiness from optional webSearch.view without reading env directly', () => {
  const minimalMock = stubRuntime();
  minimalMock.webSearch = {
    hasKey: (account) => account === 'owner',
    tregEnabled: (account) => account === 'owner',
  };
  const envWithHostExa = { BOTROOM_EXA_API_KEY: 'exa-should-not-be-read-directly' };
  const ownerMinimal = outsideServicesView(minimalMock, 'owner', { isOwner: true }, envWithHostExa);
  assert.equal(ownerMinimal.services.find((s) => s.id === 'tavily')?.state, 'on');
  assert.equal(ownerMinimal.services.find((s) => s.id === 'treg')?.state, 'on');
  assert.equal(ownerMinimal.services.find((s) => s.id === 'exa')?.state, 'off');

  const partialExaMock = stubRuntime();
  partialExaMock.webSearch = {
    hasKey: () => true,
    view: () => ({ exa: { connected: false, readable: null, hostConfigured: true } }),
  };
  const partialView = outsideServicesView(partialExaMock, 'owner', { isOwner: true }, {});
  assert.equal(partialView.services.find((s) => s.id === 'tavily')?.state, 'on');
  assert.equal(partialView.services.find((s) => s.id === 'exa')?.state, 'host');
});

test('outsideServicesView keeps Exa account separation, host-only fallback, unreadable key handling, and fail-safe errors', () => {
  const views: Record<
    string,
    NonNullable<ReturnType<NonNullable<ServicesRuntime['webSearch']['view']>>>
  > = {
    owner: {
      connected: true,
      readable: true,
      usingHouseholdKey: false,
      exa: { connected: true, readable: true, hostConfigured: false },
    },
    member: {
      connected: false,
      readable: null,
      usingHouseholdKey: true,
      exa: { connected: false, readable: null, hostConfigured: false },
    },
    'host-only': {
      connected: false,
      readable: null,
      usingHouseholdKey: false,
      exa: { connected: false, readable: null, hostConfigured: true },
    },
    'both-account-and-host': {
      connected: false,
      readable: null,
      usingHouseholdKey: false,
      exa: { connected: true, readable: true, hostConfigured: true },
    },
    'unreadable-no-host': {
      connected: true,
      readable: false,
      usingHouseholdKey: false,
      exa: { connected: true, readable: false, hostConfigured: false },
    },
    'unreadable-with-host': {
      connected: false,
      readable: null,
      usingHouseholdKey: false,
      exa: { connected: true, readable: false, hostConfigured: true },
    },
    'exa-only': {
      connected: false,
      readable: null,
      usingHouseholdKey: false,
      exa: { connected: true, readable: true, hostConfigured: false },
    },
  };
  const runtime = stubRuntime();
  runtime.webSearch = {
    hasKey: (account) => account === 'owner' || account === 'member' || account === 'exa-only',
    view: (account) => {
      const entry = views[account];
      if (!entry) throw new Error('search view unavailable');
      return entry;
    },
  };

  const state = (account: string, id: string, isOwner = false) =>
    outsideServicesView(runtime, account, { isOwner }, {}).services.find((s) => s.id === id)?.state;

  assert.equal(state('owner', 'tavily', true), 'on');
  assert.equal(state('owner', 'exa', true), 'on');
  assert.equal(state('member', 'tavily'), 'on');
  assert.equal(state('member', 'exa'), 'off');
  assert.equal(state('host-only', 'tavily'), 'off');
  assert.equal(state('host-only', 'exa'), 'host');
  assert.equal(state('both-account-and-host', 'exa'), 'on');
  assert.equal(state('unreadable-no-host', 'tavily'), 'off');
  assert.equal(state('unreadable-no-host', 'exa'), 'off');
  assert.equal(state('unreadable-with-host', 'exa'), 'host');
  assert.equal(state('exa-only', 'tavily'), 'off');
  assert.equal(state('exa-only', 'exa'), 'on');
  assert.equal(state('broken', 'exa'), 'unknown');
  assert.equal(state('broken', 'tavily'), 'unknown');
});
