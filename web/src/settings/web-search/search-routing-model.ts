import { CORRUPT_SEARCH_PREFERENCE_CODE } from '../../../../contracts/generated/client.generated.mjs';
import type {
  SearchProviderId,
  SearchRoutingPreference,
  SearchStrategy,
} from '../../../../contracts/generated/api-types.generated.ts';
import type { Tone } from '@/forms';

export { CORRUPT_SEARCH_PREFERENCE_CODE };
export type { SearchProviderId, SearchRoutingPreference, SearchStrategy };

export type SearchRoutingValue = {
  readonly strategy: SearchRoutingPreference['strategy'];
  readonly order: readonly SearchRoutingPreference['order'][number][];
};

export type ProviderReadinessSource = 'personal' | 'household' | 'environment';

export type ProviderReadiness =
  | {
      readonly state: 'ready';
      readonly source?: ProviderReadinessSource;
      readonly last4?: string | null;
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

export function normalizeProviderOrder(
  order: readonly SearchProviderId[],
): readonly [SearchProviderId, SearchProviderId] {
  for (const id of order) {
    if (id === 'exa') return ['exa', 'tavily'];
    if (id === 'tavily') return ['tavily', 'exa'];
  }
  return ['tavily', 'exa'];
}

export function providerLabel(id: SearchProviderId, providers: SearchProviderReadinessMap): string {
  const custom = providers[id].label?.trim();
  if (custom && custom.length > 0) return custom;
  return DEFAULT_PROVIDER_LABELS[id];
}

function readySummary(
  source: ProviderReadinessSource | undefined,
  last4: string | null | undefined,
): string {
  const trimmedLast4 = last4?.trim() ?? '';
  const safeLast4 = SAFE_LAST4_PATTERN.test(trimmedLast4) ? trimmedLast4 : null;
  switch (source) {
    case 'household':
      return 'Ready using the household shared key.';
    case 'environment':
      return 'Ready via host configuration.';
    case 'personal':
    case undefined:
      return safeLast4 ? `Ready. Key ending ${safeLast4}.` : 'Ready to search with your saved key.';
  }
}

export function describeProviderReadiness(readiness: ProviderReadiness): {
  readonly tone: Tone;
  readonly badgeLabel: string;
  readonly summary: string;
} {
  let tone: Tone;
  let badgeLabel: string;
  let baseSummary: string;

  switch (readiness.state) {
    case 'ready':
      tone = 'online';
      badgeLabel = 'Ready';
      baseSummary = readySummary(readiness.source, readiness.last4);
      break;
    case 'missing_key':
      tone = 'off';
      badgeLabel = 'Not configured';
      baseSummary = 'Add a key to use this provider.';
      break;
    case 'unreadable_key':
      tone = 'attention';
      badgeLabel = 'Needs attention';
      baseSummary = 'Saved key can’t be read. Replace or remove it to use this provider.';
      break;
    case 'unavailable':
      tone = 'offline';
      badgeLabel = 'Unavailable';
      baseSummary = 'Unavailable right now; skipped during search.';
      break;
  }

  const detail = readiness.detail?.trim();
  return {
    tone,
    badgeLabel,
    summary: detail ? `${baseSummary} ${detail}` : baseSummary,
  };
}

export function describeStrategyDisclosure(
  strategy: SearchStrategy,
  order: readonly [SearchProviderId, SearchProviderId],
  providers: SearchProviderReadinessMap,
): {
  readonly summary: string;
  readonly readinessNote: string | null;
} {
  const [firstId, secondId] = order;
  const firstLabel = providerLabel(firstId, providers);
  const secondLabel = providerLabel(secondId, providers);
  const firstReady = providers[firstId].readiness.state === 'ready';
  const secondReady = providers[secondId].readiness.state === 'ready';

  let readinessNote: string | null = null;
  if (!firstReady && !secondReady) {
    readinessNote =
      'Neither provider is ready right now. Add or repair at least one provider key before bots can run web searches.';
  } else if (firstReady !== secondReady) {
    const onlyReadyLabel = firstReady ? firstLabel : secondLabel;
    if (strategy === 'blend') {
      readinessNote = `Only ${onlyReadyLabel} is ready right now, so queries are sent only to ${onlyReadyLabel} until another provider is ready.`;
    } else if (!firstReady) {
      readinessNote = `${firstLabel} is not ready right now, so Botroom skips it and searches with ${onlyReadyLabel}.`;
    }
  }

  switch (strategy) {
    case 'priority':
      return {
        summary: `Sequential fallback: sends each query to ${firstLabel} first, and falls back to ${secondLabel} only if ${firstLabel} is unavailable, errors, hits a provider rate limit, or returns no results. Botroom spending limits stop search instead of falling back. Usually sends one provider request per search when the first provider succeeds; usage and charges depend on each provider’s own plan.`,
        readinessNote,
      };
    case 'blend':
      return {
        summary: `Parallel search: sends each query to every ready provider at the same time and merges results with ${firstLabel} prioritized before ${secondLabel}. Querying multiple providers in parallel uses quota on each provider queried and may increase total usage or costs under each provider’s own billing terms.`,
        readinessNote,
      };
  }
}
