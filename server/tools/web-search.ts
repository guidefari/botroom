import type { DatabaseSync } from 'node:sqlite';
import {
  OverallLimitError,
  PersonalSpendHolds,
  UNKNOWN_SPEND,
  budgetState,
  type CostBudgets,
  type CostEventInput,
  type CostMeta,
  type CostQuantity,
  type Costs,
  type Micros,
  type SpendHoldHandle,
} from '../spend/index.ts';
import { HOUSEHOLD_OWNER } from '../access/index.ts';
import { Credentials, viaMeta, type AccountCredential, type ProviderKeys } from '../vault/index.ts';
import { DEFAULT_SEARCH_PROVIDER, searchProvider, type SearchProvider } from './search-registry.ts';
import { fenceSafe } from '../trust/index.ts';
import { WebSearchError, searchSettings, saveSearchKey } from './web-search-settings.ts';
import { searchTreg, TREG } from './treg.ts';
import { Lru, bounded } from './web-search-cache.ts';
import {
  LIMITS,
  UNTRUSTED_NOTE,
  checkArgs,
  normaliseUrl,
  dedupeUrlKey,
  type CheckedQuery,
  type ProviderResult,
  type SearchOutcome,
  type SearchResult,
  type SearchScope,
  type WebSearchInput,
} from './web-search-query.ts';

export { LIMITS, UNTRUSTED_NOTE, checkArgs, formatResult } from './web-search-query.ts';
export type { WebSearchInput, SearchResult, SearchOutcome } from './web-search-query.ts';
export { WebSearchError } from './web-search-settings.ts';

export type MeteredProviderSpec = {
  readonly id: string;
  readonly label: string;
  readonly microsPerQuery: Micros;
  readonly missingKeyMessage?: string;
  readonly costQuantity?: CostQuantity;
  readonly costMeta?: CostMeta;
};
export type MeteredProviderError = {
  readonly status: 'no_key' | 'provider_error';
  readonly reason?: string;
  readonly retryable?: boolean;
  readonly tried?: string[];
  readonly message: string;
};
export type MeteredProviderCallOutcome =
  | { readonly error: MeteredProviderError; readonly results?: undefined }
  | { readonly results: ProviderResult[]; readonly error?: undefined };
export type MeteredProviderOutcome =
  | { readonly status: 'ok'; readonly results: ProviderResult[]; readonly cached: boolean }
  | { readonly status: 'over_cap'; readonly reason: 'budget' | 'overall'; readonly message: string }
  | MeteredProviderError;
type SearchKeys = Pick<
  ProviderKeys,
  'available' | 'status' | 'set' | 'remove' | 'keyId' | 'get'
> & { db: DatabaseSync };
type SearchCredentials = Pick<Credentials, 'forAccount' | 'shared' | 'owner'>;
type SearchCosts = Pick<Costs, 'summary' | 'viaOwnerTotal' | 'record'>;
type SearchBudgets = Pick<CostBudgets, 'track' | 'cap' | 'assertOverall' | 'unknownHolds'>;
type WebSearchOptions = {
  keys: SearchKeys;
  credentials?: SearchCredentials;
  costs?: SearchCosts | null;
  budgets?: SearchBudgets | null;
  periodStart?: () => number;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  endpoints?: Record<string, string>;
  timeoutMs?: number;
  report?: (message: string) => void;
};

const CACHE_MS = 600_000;
const CACHE_ENTRIES = 200;
const TIMEOUT_MS = 10_000;
const NO_SEARCH_GUIDANCE =
  'Check relevant saved evidence or known primary pages with web_read. Use your own browser to visit public HTTPS sites directly. Respect the same spending limits on every route. If current facts remain unverified, say so.';
const discard = (response: Response) => response.body?.cancel().catch(() => {});

export class WebSearch {
  declare keys: SearchKeys;
  declare credentials: SearchCredentials;
  declare costs: SearchCosts | null;
  declare budgets: SearchBudgets | null;
  declare periodStart: () => number;
  declare fetchImpl: typeof globalThis.fetch;
  declare now: () => number;
  declare endpoints: Record<string, string>;
  declare timeoutMs: number;
  declare report: (message: string) => void;
  declare cache: Lru<ProviderResult[]>;
  declare sources: Map<string, Map<string, string>>;
  declare holds: PersonalSpendHolds;
  declare reserved: Map<string, Micros>;

  constructor({
    keys,
    credentials = new Credentials({ db: keys.db, keys }),
    costs = null,
    budgets = null,
    periodStart = () => 0,
    fetch: fetchImpl = (...args) => globalThis.fetch(...args),
    now = Date.now,
    endpoints = {},
    timeoutMs = TIMEOUT_MS,
    report = () => {},
  }: WebSearchOptions) {
    Object.assign(this, {
      keys,
      credentials,
      costs,
      budgets,
      periodStart,
      fetchImpl,
      now,
      endpoints: { ...endpoints },
      timeoutMs,
      report,
    });
    keys.db.exec(
      'CREATE TABLE IF NOT EXISTS treg_settings(account TEXT PRIMARY KEY, enabled INTEGER NOT NULL)',
    );
    this.cache = new Lru(CACHE_ENTRIES, CACHE_MS, now);
    this.sources = new Map();
    this.holds = new PersonalSpendHolds({ now });
    this.reserved = this.holds.reserved;
    budgets?.track(
      'web_search',
      (account) => this.reserved.get(account) ?? 0,
      (account) => this.holds.unknown(account),
    );
  }
  base(spec: Pick<SearchProvider, 'id' | 'base'>) {
    return this.endpoints[spec.id] ?? spec.base;
  }

  tregEnabled(account: string) {
    return (
      !!this.keys.keyId(account, 'treg') &&
      !!this.keys.db
        .prepare('SELECT 1 FROM treg_settings WHERE account=? AND enabled=1')
        .get(account)
    );
  }
  setTregEnabled(account: string, enabled: boolean) {
    if (!this.keys.keyId(account, 'treg')) throw new WebSearchError('Save a Treg key first.');
    this.keys.db
      .prepare(
        'INSERT INTO treg_settings(account,enabled) VALUES (?,?) ON CONFLICT(account) DO UPDATE SET enabled=excluded.enabled',
      )
      .run(account, Number(enabled));
  }
  view(account: string) {
    return searchSettings(this, account);
  }
  hasKey(account: string) {
    return !!this.credentials.forAccount(account, DEFAULT_SEARCH_PROVIDER).credential;
  }
  async addKey(account: string, provider: unknown, key: unknown) {
    await saveSearchKey(this, account, provider, key);
    return this.view(account);
  }
  removeKey(account: string, provider: unknown) {
    const spec = provider === 'treg' ? TREG : searchProvider(provider);
    if (!spec) throw new WebSearchError('Unknown search provider.');
    this.keys.remove(account, spec.id);
    if (spec === TREG)
      this.keys.db.prepare('DELETE FROM treg_settings WHERE account=?').run(account);
    this.cache.drop(`${account}\0${spec.id}\0`);
    return this.view(account);
  }

  capState(account: string) {
    const capMicros = this.budgets?.cap(account, 'web_search') ?? null;
    const from = this.periodStart(),
      to = this.now() + 1;
    const spentMicros = this.costs
      ? this.costs.summary({ account, from, to, source: 'web_search' }).amountMicros +
        (account === this.credentials.owner
          ? this.costs.viaOwnerTotal({ from, to, source: 'web_search' })
          : 0)
      : 0;
    return { capMicros, spentMicros, state: budgetState(spentMicros, capMicros) };
  }
  reserve(account: string, micros: Micros, resource: string = DEFAULT_SEARCH_PROVIDER) {
    return this.reserveFor(account, null, micros, resource);
  }

  reserveFor(
    account: string,
    via: AccountCredential['owner'] | null,
    micros: Micros,
    resource: string = DEFAULT_SEARCH_PROVIDER,
  ): SpendHoldHandle | null {
    const holder = via === HOUSEHOLD_OWNER ? this.credentials.owner : account;
    for (const who of new Set([account, holder])) {
      const { capMicros, spentMicros } = this.capState(who);
      if (capMicros !== null && spentMicros + (this.reserved.get(who) ?? 0) + micros > capMicros)
        return null;
      this.budgets?.assertOverall(who, micros);
    }
    return this.holds.reserve({ account, holder, amountMicros: micros, resource });
  }

  async queryProvider(
    account: string,
    provider: MeteredProviderSpec,
    checked: CheckedQuery,
    execute: (key: string, hold: SpendHoldHandle) => Promise<MeteredProviderCallOutcome>,
    { runId = null, botId = null, chatId = null, signal }: SearchScope = {},
  ): Promise<MeteredProviderOutcome> {
    signal?.throwIfAborted();
    const { credential, owner: via } = this.credentials.forAccount(account, provider.id);
    let key: string | null | undefined;
    try {
      key = credential?.get() ?? null;
    } catch {}
    if (key === undefined)
      return {
        status: 'no_key',
        reason: 'unreadable',
        message: `The saved ${provider.label} key can’t be read. The person can remove it and add it again in Settings → Tools → Web search.`,
      };
    if (!credential || !key)
      return {
        status: 'no_key',
        message:
          provider.missingKeyMessage ??
          `Web search isn’t set up. The person can add a ${provider.label} key in Settings → Tools → Web search. ${NO_SEARCH_GUIDANCE}`,
      };

    signal?.throwIfAborted();
    const cacheKey = `${account}\0${provider.id}\0${credential.keyId}\0${JSON.stringify([checked.query.toLowerCase(), checked.freshness, checked.site, checked.maxResults])}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return { status: 'ok', results: cached, cached: true };
    const shared = via === HOUSEHOLD_OWNER;
    const holder = shared ? this.credentials.owner : account;
    let hold: SpendHoldHandle | null;
    try {
      hold = this.reserveFor(account, via, provider.microsPerQuery, provider.id);
    } catch (error) {
      if (!(error instanceof OverallLimitError)) throw error;
      const budgets = this.budgets;
      const unknown =
        shared && budgets !== null && [account, holder].some((w) => budgets.unknownHolds(w).length);
      const message = shared
        ? `The shared search key has reached an overall monthly limit. Check your limit in Settings → Usage & limits, or ask the owner to check theirs.${unknown ? ` ${UNKNOWN_SPEND}` : ''}`
        : error.message;
      return {
        status: 'over_cap',
        reason: 'overall',
        message: `Didn’t search: ${message} ${NO_SEARCH_GUIDANCE}`,
      };
    }
    if (!hold)
      return {
        status: 'over_cap',
        reason: 'budget',
        message: `Didn’t search: this month’s web search budget is used. The person can raise it in Settings › Usage & limits.${this.holds.unknown(holder).length || this.holds.unknown(account).length ? ` ${UNKNOWN_SPEND}` : ''}`,
      };
    try {
      const outcome = await execute(key, hold);
      if (outcome.error) {
        signal?.throwIfAborted();
        return outcome.error;
      }
      hold.finish({
        complete: true,
        record: () =>
          this.record({
            account,
            botId,
            chatId,
            runId,
            kind: 'search',
            resource: provider.id,
            quantity: provider.costQuantity ?? { searches: 1 },
            amountMicros: provider.microsPerQuery,
            pricing: 'metered',
            meta: { ...provider.costMeta, ...viaMeta(via) },
          }),
      });
      signal?.throwIfAborted();
      this.cache.set(cacheKey, outcome.results);
      return { status: 'ok', results: outcome.results, cached: false };
    } finally {
      hold.finish();
    }
  }

  async search(
    account: string,
    args: WebSearchInput | null | undefined,
    scope: SearchScope = {},
  ): Promise<SearchOutcome> {
    const { runId = null, rootRunId = null, signal } = scope;
    signal?.throwIfAborted();
    const spec = searchProvider(DEFAULT_SEARCH_PROVIDER);
    if (!spec) throw new WebSearchError('Unknown search provider.');
    const checked = checkArgs(args);
    const query = typeof args?.query === 'string' ? fenceSafe(args.query, LIMITS.queryChars) : '';
    if (checked.problem)
      return { status: 'refused', query, reason: 'bad_arguments', message: checked.problem };
    if (args?.source !== undefined) {
      const base = { query, provider: 'treg', source: args.source };
      if (!this.tregEnabled(account))
        return {
          ...base,
          status: 'no_key',
          reason: 'disabled',
          message:
            'Treg is off. For a direct request that requires Treg, use propose_setting with open_settings and section web-search.',
        };
      let token: string | null = null;
      try {
        token = this.keys.get(account, 'treg');
      } catch {}
      if (!token)
        return {
          ...base,
          status: 'no_key',
          reason: 'unreadable',
          message: 'Replace the Treg key in Settings → Tools → Web search.',
        };
      const reply = await searchTreg(
        this.fetchImpl,
        token,
        args.source,
        checked,
        this.timeoutMs,
        signal,
      );
      if ('status' in reply) return { ...base, ...reply };
      const results = this.listResults(reply.rows, rootRunId ?? runId, checked.maxResults);
      if (!results.length)
        return {
          ...base,
          status: reply.rows.length ? 'provider_error' : 'no_results',
          message: reply.rows.length ? 'Treg returned no usable links.' : 'No results.',
        };
      return { ...base, status: 'ok', results, note: UNTRUSTED_NOTE };
    }
    const base = { query: fenceSafe(checked.query, LIMITS.queryChars), provider: spec.id };
    const raw = await this.queryProvider(
      account,
      {
        ...spec,
        missingKeyMessage: `Web search isn’t set up. The person can add a ${spec.label} key in Settings → Tools → Web search (1,000 free searches a month). ${NO_SEARCH_GUIDANCE}`,
        costQuantity: { searches: 1, credits: 1 },
        costMeta: { depth: 'basic' },
      },
      checked,
      async (key, hold) => {
        const outcome = await this.call(spec, key, checked, hold, signal);
        return outcome;
      },
      scope,
    );
    if (raw.status !== 'ok') return { ...base, ...raw };
    const results = this.listResults(raw.results, rootRunId ?? runId, checked.maxResults);
    if (!results.length)
      return {
        ...base,
        status: 'no_results',
        cached: raw.cached,
        message: 'No results. Try different words, or drop freshness or site.',
      };
    return { ...base, status: 'ok', cached: raw.cached, results, note: UNTRUSTED_NOTE };
  }

  async call(
    spec: SearchProvider,
    key: string,
    { query, freshness, site, maxResults }: CheckedQuery,
    hold: SpendHoldHandle,
    signal?: AbortSignal,
  ): Promise<MeteredProviderCallOutcome> {
    const body = {
      query,
      search_depth: 'basic',
      max_results: maxResults,
      include_answer: false,
      include_raw_content: false,
      include_images: false,
      include_published_date: true,
      ...(freshness ? { time_range: freshness } : {}),
      ...(site ? { include_domains: [site] } : {}),
    };
    const providerError = (message: string, retryable = true): MeteredProviderCallOutcome => ({
      error: { status: 'provider_error', retryable, tried: [spec.id], message },
    });
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await hold.fetch(this.fetchImpl)(`${this.base(spec)}/search`, {
        method: 'POST',
        redirect: 'manual',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
    } catch (error) {
      signal?.throwIfAborted();
      return providerError(
        error instanceof Error && error.name === 'TimeoutError'
          ? `${spec.label} didn’t answer within ${Math.round(this.timeoutMs / 1000)} s.`
          : `Couldn’t reach ${spec.label}.`,
      );
    }
    if (!response.ok) {
      await discard(response);
      if (response.status === 401 || response.status === 403)
        return {
          error: {
            status: 'no_key',
            reason: 'rejected',
            message: `${spec.label} didn’t accept the saved key. The person can replace it in Settings → Tools → Web search.`,
          },
        };
      if (response.status === 432 || response.status === 433)
        return providerError(
          `The ${spec.label} account’s search allowance is used up for now.`,
          false,
        );
      if (response.status === 429)
        return providerError(`${spec.label} is rate limiting searches. Try again shortly.`);
      return providerError(`${spec.label} answered with an error (${response.status}).`);
    }
    try {
      const json: { results?: unknown } | null | undefined = await response.json();
      return { results: Array.isArray(json?.results) ? json.results : [] };
    } catch {
      signal?.throwIfAborted();
      return providerError(`${spec.label} sent an answer Botroom couldn’t read.`);
    }
  }

  listResults(raw: ProviderResult[], scope: string | null, max: number): SearchResult[] {
    const ids: Map<string, string> = scope
      ? bounded(this.sources, scope, () => new Map())
      : new Map();
    const seen = new Set(),
      out: SearchResult[] = [];
    for (const item of raw) {
      if (out.length >= max) break;
      if (!item || typeof item !== 'object') continue;
      const url = normaliseUrl(item.url);
      if (!url) continue;
      const key = item.reviewKey
        ? JSON.stringify([dedupeUrlKey(url), item.reviewKey])
        : dedupeUrlKey(url);
      if (seen.has(key)) continue;
      seen.add(key);
      const domain = new URL(url).hostname.replace(/^www\./, '');
      const published =
        typeof item.published_date === 'string' && !Number.isNaN(Date.parse(item.published_date))
          ? new Date(item.published_date).toISOString().slice(0, 10)
          : null;
      const result = {
        id: ids.get(key) ?? `S${ids.size + 1}`,
        title:
          (typeof item.title === 'string' && fenceSafe(item.title, LIMITS.titleChars)) || domain,
        url,
        domain,
        published,
        snippet:
          typeof item.content === 'string' ? fenceSafe(item.content, LIMITS.snippetChars) : '',
      };
      if (JSON.stringify(result).length > LIMITS.resultBytes) {
        result.snippet = '';
        if (JSON.stringify(result).length > LIMITS.resultBytes) continue;
      }
      ids.set(key, result.id);
      out.push(result);
    }
    return out;
  }

  record(event: Omit<CostEventInput, 'source' | 'currency'>) {
    try {
      if (!this.costs) return false;
      this.costs.record({ source: 'web_search', currency: 'USD', ...event });
      return true;
    } catch {
      this.report('A web search usage record could not be saved.');
    }
  }
}
