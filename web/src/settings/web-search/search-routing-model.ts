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

export type SearchProviderReadinessMap = {
  readonly tavily: SearchProviderEntry;
  readonly exa: SearchProviderEntry & { readonly hostConfigured?: boolean };
};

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
  if (data.availability?.tavily.status === 'unreadable') {
    tavilyReadiness = { state: 'unreadable_key' };
  } else if (data.connected) {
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
    exa: {
      label: exa?.label ?? 'Exa',
      readiness: exaReadiness,
      hostConfigured: !!exa?.hostConfigured,
    },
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

function exaRoutingNotes(providers: SearchProviderReadinessMap): string[] {
  const notes: string[] = [];
  if (providers.exa.readiness.state === 'saved_unverified')
    notes.push('Exa is checked on first use.');
  if (providers.exa.hostConfigured || providers.exa.readiness.state === 'host_only')
    notes.push('Host Exa works in Automatic only.');
  return notes;
}

export function describeRoutingSummary(
  value: SearchRoutingValue | null,
  providers: SearchProviderReadinessMap,
): { readonly label: string; readonly detail: string } {
  const exaReady = isAccountConfigured(providers.exa.readiness);
  const host = providers.exa.hostConfigured || providers.exa.readiness.state === 'host_only';
  if (value === null) {
    const tavilyReady = isAccountConfigured(providers.tavily.readiness);
    let detail: string;
    if (host) {
      detail = tavilyReady
        ? 'Uses Tavily and host Exa, Automatic only.'
        : 'Uses host Exa, Automatic only.';
    } else if (exaReady) {
      detail = tavilyReady ? 'Tries Tavily first, then Exa.' : 'Uses Exa.';
      if (providers.exa.readiness.state === 'saved_unverified')
        detail += ' Exa is checked on first use.';
    } else if (tavilyReady) {
      detail = 'Uses Tavily.';
    } else {
      detail = 'Connect a provider to start searching.';
    }
    return { label: 'Automatic', detail };
  }
  const normalized = normalizeProviderOrder(value.order);
  if (normalized.length === 0) {
    return { label: 'Search routing', detail: 'No valid search provider is selected.' };
  }
  if (normalized.length === 1) {
    const [onlyId] = normalized;
    const otherId: SearchProviderId = onlyId === 'tavily' ? 'exa' : 'tavily';
    const label = providerLabel(onlyId, providers);
    const other = providerLabel(otherId, providers);
    const readiness = providers[onlyId].readiness;
    const parts = [`${other} excluded.`];
    if (readiness.state === 'host_only') parts.push(`${label} has no account key.`);
    else if (!isAccountConfigured(readiness)) parts.push(`${label} has no usable key.`);
    if (onlyId === 'exa') parts.push(...exaRoutingNotes(providers));
    return { label: `Only ${label}`, detail: parts.join(' ') };
  }
  const [firstId, secondId] = normalized;
  const firstLabel = providerLabel(firstId, providers);
  const secondLabel = providerLabel(secondId, providers);
  const firstUsable = isAccountConfigured(providers[firstId].readiness);
  const secondUsable = isAccountConfigured(providers[secondId].readiness);
  const parts: string[] = [];
  let label: string;
  if (value.strategy === 'priority') {
    label = `Priority: ${firstLabel}, then ${secondLabel}`;
    if (firstUsable && secondUsable)
      parts.push(`Uses ${secondLabel} if ${firstLabel} returns no results or fails.`);
    if (!firstUsable && secondUsable)
      parts.push(`${firstLabel} has no usable key; uses ${secondLabel}.`);
    else if (firstUsable && !secondUsable) parts.push(`${secondLabel} has no usable key.`);
    else if (!firstUsable && !secondUsable) parts.push('Neither provider has a usable key.');
  } else {
    label = `Blend: ${firstLabel} + ${secondLabel}`;
    parts.push('Queries both ready providers in parallel.');
    if (firstUsable !== secondUsable) {
      const only = firstUsable ? firstLabel : secondLabel;
      const missing = firstUsable ? secondLabel : firstLabel;
      parts.push(`Only ${only} is used until ${missing} has a usable key.`);
    } else if (!firstUsable && !secondUsable) {
      parts.push('Neither provider has a usable key.');
    }
  }
  parts.push(...exaRoutingNotes(providers));
  return { label, detail: parts.join(' ') };
}
