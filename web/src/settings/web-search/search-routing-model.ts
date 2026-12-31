import { CORRUPT_SEARCH_PREFERENCE_CODE } from '../../../../contracts/generated/client.generated.mjs';
import type {
  SearchProviderId,
  SearchRoutingPreference,
  SearchStrategy,
} from '../../../../contracts/generated/api-types.generated.ts';
import type { Tone } from '@/forms';
import type { WebSearchSettings } from '@/web-search';

export { CORRUPT_SEARCH_PREFERENCE_CODE };
export type { SearchProviderId, SearchRoutingPreference, SearchStrategy };

type SearchProviderOrder = SearchRoutingPreference['order'];
export type NormalizedProviderOrder = readonly [] | SearchProviderOrder;
export type SearchRoutingMode = 'automatic' | 'single' | 'priority' | 'blend';

export type SearchRoutingValue = {
  readonly strategy: SearchRoutingPreference['strategy'];
  readonly order: readonly SearchProviderId[];
};

export type ProviderReadiness =
  | {
      readonly state: 'ready';
      readonly source?: 'personal' | 'household';
      readonly last4?: string | null;
      readonly detail?: string;
    }
  | {
      readonly state: 'saved_unverified';
      readonly last4?: string | null;
      readonly detail?: string;
    }
  | {
      readonly state: 'host_only';
      readonly detail?: string;
    }
  | {
      readonly state: 'missing_key';
      readonly detail?: string;
    }
  | {
      readonly state: 'unreadable_key';
      readonly detail?: string;
    }
  | {
      readonly state: 'unavailable';
      readonly detail?: string;
    };

export type SearchProviderEntry = {
  readonly label?: string;
  readonly readiness: ProviderReadiness;
};

export type SearchProviderReadinessMap = Readonly<Record<SearchProviderId, SearchProviderEntry>>;

const DEFAULT_PROVIDER_LABELS: Readonly<Record<SearchProviderId, string>> = {
  tavily: 'Tavily',
  exa: 'Exa',
};

const SAFE_LAST4_PATTERN = /^[A-Za-z0-9·•*_-]{1,4}$/;

export function safeLast4(last4: string | null | undefined): string | null {
  const trimmed = last4?.trim() ?? '';
  return SAFE_LAST4_PATTERN.test(trimmed) ? trimmed : null;
}

export function normalizeProviderOrder(
  order: readonly SearchProviderId[],
): NormalizedProviderOrder {
  let first: SearchProviderId | undefined;
  let second: SearchProviderId | undefined;
  for (const id of order) {
    if (id !== 'tavily' && id !== 'exa') continue;
    if (first === undefined) {
      first = id;
    } else if (id !== first && second === undefined) {
      second = id;
    }
  }
  if (first === undefined) return [];
  if (second === undefined) return [first];
  return [first, second];
}

export function routingModeOf(value: SearchRoutingValue | null): SearchRoutingMode | null {
  if (value === null) return 'automatic';
  const normalized = normalizeProviderOrder(value.order);
  if (normalized.length === 0) return null;
  if (normalized.length === 1) return 'single';
  return value.strategy;
}

export function providerLabel(id: SearchProviderId, providers: SearchProviderReadinessMap): string {
  const custom = providers[id].label?.trim();
  if (custom && custom.length > 0) return custom;
  return DEFAULT_PROVIDER_LABELS[id];
}

function isAccountConfigured(readiness: ProviderReadiness): boolean {
  return readiness.state === 'ready' || readiness.state === 'saved_unverified';
}

function accountKeyReadiness(
  provider: Pick<WebSearchSettings, 'readable' | 'last4' | 'verification' | 'verificationNote'>,
  unreadableDetail?: string,
): ProviderReadiness {
  if (provider.readable === false) {
    return unreadableDetail
      ? { state: 'unreadable_key', detail: unreadableDetail }
      : { state: 'unreadable_key' };
  }
  if (provider.verification === 'first_use') {
    return {
      state: 'saved_unverified',
      last4: provider.last4,
      detail: provider.verificationNote,
    };
  }
  return { state: 'ready', source: 'personal', last4: provider.last4 };
}

export function providerReadinessFromSettings(data: WebSearchSettings): SearchProviderReadinessMap {
  let tavilyReadiness: ProviderReadiness;
  if (data.connected) {
    tavilyReadiness = accountKeyReadiness(data);
  } else if (data.usingHouseholdKey) {
    tavilyReadiness = { state: 'ready', source: 'household' };
  } else {
    tavilyReadiness = { state: 'missing_key' };
  }

  let exaReadiness: ProviderReadiness;
  const exa = data.exa;
  if (!exa) {
    exaReadiness = { state: 'unavailable' };
  } else if (exa.connected) {
    exaReadiness = accountKeyReadiness(
      exa,
      exa.hostConfigured
        ? 'Host-configured Exa applies to Automatic mode only and is separate from your saved key.'
        : undefined,
    );
  } else if (exa.hostConfigured) {
    exaReadiness = { state: 'host_only' };
  } else {
    exaReadiness = { state: 'missing_key' };
  }

  return {
    tavily: { label: data.label, readiness: tavilyReadiness },
    exa: { label: exa?.label ?? 'Exa', readiness: exaReadiness },
  };
}

export function describeProviderReadiness(readiness: ProviderReadiness): {
  readonly tone: Tone;
  readonly badgeLabel: string;
  readonly summary: string;
} {
  let tone: Tone;
  let badgeLabel: string;
  let summary: string;
  const detail = readiness.detail?.trim();

  switch (readiness.state) {
    case 'ready': {
      tone = 'online';
      badgeLabel = 'Ready';
      const masked = safeLast4(readiness.last4);
      if (readiness.source === 'household') {
        summary = 'Ready using the household shared key.';
      } else {
        summary = masked ? `Ready. Key ending ${masked}.` : 'Ready to search with your saved key.';
      }
      break;
    }
    case 'saved_unverified': {
      tone = 'attention';
      badgeLabel = 'Saved, unverified';
      const masked = safeLast4(readiness.last4);
      const note = detail || 'Saved locally, checked on first use.';
      summary = masked ? `Key ending ${masked}. ${note}` : note;
      return { tone, badgeLabel, summary };
    }
    case 'host_only':
      tone = 'off';
      badgeLabel = 'Automatic only';
      summary =
        'Host-configured for Automatic mode only. Add your own key to use this provider in explicit account routes.';
      break;
    case 'missing_key':
      tone = 'off';
      badgeLabel = 'Not configured';
      summary = 'Add a key to use this provider.';
      break;
    case 'unreadable_key':
      tone = 'attention';
      badgeLabel = 'Needs attention';
      summary = 'Saved key can’t be read. Replace or remove it to use this provider.';
      break;
    case 'unavailable':
      tone = 'offline';
      badgeLabel = 'Unavailable';
      summary = 'Unavailable right now; skipped during search.';
      break;
  }

  return { tone, badgeLabel, summary: detail ? `${summary} ${detail}` : summary };
}

function unverifiedNote(
  order: readonly SearchProviderId[],
  providers: SearchProviderReadinessMap,
): string | null {
  const unverified = order
    .filter((id) => providers[id].readiness.state === 'saved_unverified')
    .map((id) => providerLabel(id, providers));
  if (unverified.length === 0) return null;
  return `${unverified.join(' and ')} ${unverified.length === 1 ? 'uses' : 'use'} a locally saved key that is checked on first search rather than verified in advance.`;
}

export function describeRoutingDisclosure(
  value: SearchRoutingValue | null,
  providers: SearchProviderReadinessMap,
): {
  readonly summary: string;
  readonly readinessNote: string | null;
} {
  if (value === null) {
    const tavilyReady = isAccountConfigured(providers.tavily.readiness);
    const exaPersonal = isAccountConfigured(providers.exa.readiness);
    const exaHost = providers.exa.readiness.state === 'host_only';

    let readinessNote: string | null = null;
    if (exaPersonal) {
      readinessNote =
        'Your personal Exa key is saved (checked on first search), and Automatic does not opt into it. Choose One provider only, Priority order, or Blend results to use your Exa key.';
    } else if (!tavilyReady && exaHost) {
      readinessNote =
        'Tavily is not configured for your account; Automatic mode can still use host-configured Exa on this server.';
    } else if (!tavilyReady && !exaHost) {
      readinessNote =
        'Neither provider is ready right now. Add or repair at least one provider key before bots can run web searches.';
    } else if (tavilyReady && exaHost) {
      readinessNote =
        'Host-configured Exa is set on this server and applies to Automatic mode only.';
    }

    return {
      summary:
        'Automatic (default): uses Botroom’s existing default search behavior. Saving a personal Exa key does not opt your account into Exa automatically. Usage and charges depend on each queried provider’s own plan.',
      readinessNote,
    };
  }

  const normalized = normalizeProviderOrder(value.order);
  if (normalized.length === 0) {
    return {
      summary:
        'No valid search provider is selected. Choose Automatic (default) or pick a provider option below.',
      readinessNote: null,
    };
  }

  if (normalized.length === 1) {
    const [onlyId] = normalized;
    const otherId: SearchProviderId = onlyId === 'tavily' ? 'exa' : 'tavily';
    const onlyLabel = providerLabel(onlyId, providers);
    const otherLabel = providerLabel(otherId, providers);
    const onlyState = providers[onlyId].readiness.state;

    let readinessNote: string | null = null;
    if (onlyState === 'host_only') {
      readinessNote = `${onlyLabel} is only host-configured for Automatic mode and has no personal account key. Add your own ${onlyLabel} key or switch back to Automatic; Botroom will not fall back to ${otherLabel} while only ${onlyLabel} is selected.`;
    } else if (!isAccountConfigured(providers[onlyId].readiness)) {
      readinessNote = `${onlyLabel} is not ready right now. Botroom will not fall back to ${otherLabel} while only ${onlyLabel} is selected.`;
    } else {
      readinessNote = unverifiedNote(normalized, providers);
    }

    return {
      summary: `Single provider: sends each query only to ${onlyLabel}, with no fallback to ${otherLabel}. Sends one provider request per search; usage and charges depend on ${onlyLabel}’s own plan.`,
      readinessNote,
    };
  }

  const [firstId, secondId] = normalized;
  const firstLabel = providerLabel(firstId, providers);
  const secondLabel = providerLabel(secondId, providers);
  const firstUsable = isAccountConfigured(providers[firstId].readiness);
  const secondUsable = isAccountConfigured(providers[secondId].readiness);

  let readinessNote: string | null = null;
  if (!firstUsable && !secondUsable) {
    readinessNote =
      'Neither provider has a usable account key for this custom route right now. Host-only Exa applies to Automatic mode only. Add or repair a provider key, or switch to Automatic.';
  } else if (firstUsable !== secondUsable) {
    const onlyUsableLabel = firstUsable ? firstLabel : secondLabel;
    if (value.strategy === 'blend') {
      readinessNote = `Only ${onlyUsableLabel} has a usable account key right now, so queries are sent only to ${onlyUsableLabel} until another provider has an account key.`;
    } else if (!firstUsable) {
      readinessNote = `${firstLabel} has no usable account key right now, so Botroom skips it and searches with ${onlyUsableLabel}.`;
    } else {
      readinessNote = unverifiedNote([firstId], providers);
    }
  } else {
    readinessNote = unverifiedNote(normalized, providers);
  }

  switch (value.strategy) {
    case 'priority':
      return {
        summary: `Sequential fallback: sends each query to ${firstLabel} first, and falls back to ${secondLabel} only if ${firstLabel} is unavailable, errors, hits a provider rate limit, or returns no results. Botroom spending limits stop search instead of falling back. Usually sends one provider request per search when the first provider succeeds; usage and charges depend on each provider’s own plan.`,
        readinessNote,
      };
    case 'blend':
      return {
        summary: `Parallel search: sends each query to every ready account provider at the same time and merges results with ${firstLabel} prioritized before ${secondLabel}. Querying multiple providers in parallel uses quota on each provider queried and may increase total usage or costs under each provider’s own billing terms.`,
        readinessNote,
      };
  }
}
