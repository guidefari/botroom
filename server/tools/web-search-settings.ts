import { WORKSPACE_OWNER, HOUSEHOLD_OWNER } from '../access/index.ts';
import { FALLS_BACK } from '../vault/index.ts';
import { EXA_SEARCH } from './exa-search.ts';
import { DEFAULT_SEARCH_PROVIDER, searchProvider } from './search-registry.ts';
import type { SearchProvider } from './search-registry.ts';
import { TREG } from './treg.ts';
import type { WebSearch } from './web-search.ts';

const EXA_ADMIN_KEY_PREFIX = 'exa_sk_admin_';

export class WebSearchError extends Error {
  declare status: number;
  declare code: string;
  constructor(
    message: string,
    { status = 400, code = 'bad_request' }: { status?: number; code?: string } = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function providerSettings(search: WebSearch, account: string, spec: SearchProvider) {
  const status = search.keys.status(account, spec.id);
  return {
    provider: spec.id,
    label: spec.label,
    storage: search.keys.available,
    allowed: true,
    usingHouseholdKey: search.credentials.forAccount(account, spec.id).owner === HOUSEHOLD_OWNER,
    ...(account === WORKSPACE_OWNER && FALLS_BACK.has(spec.id)
      ? { householdCanUse: search.credentials.shared(spec.id) }
      : {}),
    connected: status.connected,
    readable: status.connected ? status.readable : null,
    last4: status.connected ? status.last4 : null,
    price: spec.price,
    verification: spec.keyVerification,
    verificationNote: spec.verificationNote,
    setup: {
      keysUrl: spec.setup.keysUrl,
      linkLabel: spec.setup.linkLabel,
      steps: [...spec.setup.steps],
      cost: spec.setup.cost,
    },
  };
}

export function searchSettings(search: WebSearch, account: string, hostExaConfigured = false) {
  const spec = searchProvider(DEFAULT_SEARCH_PROVIDER);
  if (!spec) throw new WebSearchError('Unknown search provider.');
  const exaSpec = searchProvider(EXA_SEARCH);
  const treg = search.keys.status(account, 'treg');
  return {
    treg: {
      connected: treg.connected,
      enabled: search.tregEnabled(account),
      readable: treg.connected ? treg.readable : null,
      last4: treg.connected ? treg.last4 : null,
    },
    unknownHolds: search.holds.unknown(account),
    availability: search.routing.availability(account, hostExaConfigured),
    ...providerSettings(search, account, spec),
    ...(exaSpec
      ? {
          exa: {
            ...providerSettings(search, account, exaSpec),
            hostConfigured: hostExaConfigured,
          },
        }
      : {}),
    budget: search.capState(account),
  };
}

export async function saveSearchKey(
  search: WebSearch,
  account: string,
  provider: unknown,
  key: unknown,
) {
  const spec = provider === 'treg' ? TREG : searchProvider(provider);
  if (!spec) throw new WebSearchError('Unknown search provider.');
  if (!search.keys.available)
    throw new WebSearchError(
      'Key storage needs the server secret (BETTER_AUTH_SECRET). Ask whoever runs Botroom.',
      { status: 503, code: 'no_storage' },
    );
  const value = typeof key === 'string' ? key.trim() : '';
  if (spec.id === EXA_SEARCH && value.toLowerCase().startsWith(EXA_ADMIN_KEY_PREFIX)) {
    throw new WebSearchError('That is an Exa Admin key. Create a regular API key for web search.', {
      code: 'bad_key',
    });
  }
  if (!spec.keyPattern.test(value))
    throw new WebSearchError(
      'invalidKeyMessage' in spec
        ? spec.invalidKeyMessage
        : 'Create an API key in Treg and paste it here.',
      { code: 'bad_key' },
    );
  if (spec === TREG || ('keyVerification' in spec && spec.keyVerification === 'remote')) {
    let response: Response;
    try {
      response = await search.fetchImpl(
        spec === TREG ? TREG.base + '/auth/me' : `${search.base(spec)}/usage`,
        {
          redirect: 'error',
          headers: spec === TREG ? { 'X-Treg-Token': value } : { authorization: `Bearer ${value}` },
          signal: AbortSignal.timeout(search.timeoutMs),
        },
      );
    } catch {
      throw new WebSearchError(
        `Couldn’t reach ${spec.label} to check the key. Nothing was saved. Try again.`,
        { status: 502, code: 'provider_unreachable' },
      );
    }
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403)
      throw new WebSearchError(`${spec.label} didn’t accept that key. Check it and try again.`, {
        code: 'bad_key',
      });
    if (!response.ok)
      throw new WebSearchError(
        `Couldn’t check the key with ${spec.label}. Nothing was saved. Try again.`,
        { status: 502, code: 'provider_unreachable' },
      );
  }
  const first = spec === TREG && !search.keys.keyId(account, 'treg');
  search.keys.set(account, spec.id, value);
  if (first) search.setTregEnabled(account, true);
  search.cache.drop(`${account}\0${spec.id}\0`);
}
