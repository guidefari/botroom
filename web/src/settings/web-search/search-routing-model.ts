import type { Tone } from '@/forms';

export type SearchProviderId = 'tavily' | 'exa';

export type SearchStrategy = 'priority' | 'blend';

export type SearchRoutingValue = {
  readonly strategy: SearchStrategy;
  readonly order: readonly SearchProviderId[];
};

export type NormalizedProviderOrder = readonly [SearchProviderId, SearchProviderId];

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
): NormalizedProviderOrder {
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

function appendDetail(base: string, detail: string | undefined): string {
  const trimmed = detail?.trim();
  if (!trimmed) return base;
  return `${base} ${trimmed}`;
}

function readySummary(
  source: ProviderReadinessSource | undefined,
  last4: string | null | undefined,
  detail: string | undefined,
): string {
  const trimmedLast4 = last4?.trim() ?? '';
  const safeLast4 = SAFE_LAST4_PATTERN.test(trimmedLast4) ? trimmedLast4 : null;
  switch (source) {
    case 'household':
      return appendDetail('Ready using the household shared key.', detail);
    case 'environment':
      return appendDetail('Ready via host configuration.', detail);
    case 'personal':
    case undefined: {
      const base = safeLast4
        ? `Ready. Key ending ${safeLast4}.`
        : 'Ready to search with your saved key.';
      return appendDetail(base, detail);
    }
  }
}

export function describeProviderReadiness(readiness: ProviderReadiness): {
  readonly tone: Tone;
  readonly badgeLabel: string;
  readonly summary: string;
} {
  switch (readiness.state) {
    case 'ready':
      return {
        tone: 'online',
        badgeLabel: 'Ready',
        summary: readySummary(readiness.source, readiness.last4, readiness.detail),
      };
    case 'missing_key':
      return {
        tone: 'off',
        badgeLabel: 'Not configured',
        summary: appendDetail('Add a key to use this provider.', readiness.detail),
      };
    case 'unreadable_key':
      return {
        tone: 'attention',
        badgeLabel: 'Needs attention',
        summary: appendDetail(
          'Saved key can’t be read. Replace or remove it to use this provider.',
          readiness.detail,
        ),
      };
    case 'unavailable':
      return {
        tone: 'offline',
        badgeLabel: 'Unavailable',
        summary: appendDetail('Unavailable right now; skipped during search.', readiness.detail),
      };
  }
}

export function providerRoleBadge(strategy: SearchStrategy, index: number): string {
  switch (strategy) {
    case 'priority':
      return index === 0 ? 'Primary' : 'Fallback';
    case 'blend':
      return index === 0 ? '1st in blend' : '2nd in blend';
  }
}

export function describeStrategyDisclosure(
  strategy: SearchStrategy,
  order: NormalizedProviderOrder,
  providers: SearchProviderReadinessMap,
): {
  readonly execution: string;
  readonly cost: string;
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
        execution: `Sequential fallback: each search goes to ${firstLabel} first, and only falls back to ${secondLabel} if ${firstLabel} is unavailable, errors, reaches its limit, or returns no results.`,
        cost: 'Typically sends one provider request per search when your primary provider succeeds. Any usage limits or charges depend on each provider’s own plan and your configured keys.',
        readinessNote,
      };
    case 'blend':
      return {
        execution: `Parallel search: each search query is sent to all ready providers at the same time and results are merged with ${firstLabel} prioritized before ${secondLabel}.`,
        cost: 'Sending the same query to multiple providers in parallel consumes quota on each provider queried and may increase total provider usage or costs according to each provider’s own billing terms.',
        readinessNote,
      };
  }
}
