import type { WebSearchExaSettings, WebSearchSettings } from '@/web-search';

const setup = { keysUrl: 'https://example.test', linkLabel: 'Open', steps: [], cost: '' };

export function exaSettings(overrides: Partial<WebSearchExaSettings> = {}): WebSearchExaSettings {
  return {
    provider: 'exa',
    label: 'Exa',
    price: '$10 free, then $7 per 1,000.',
    storage: true,
    allowed: true,
    connected: false,
    usingHouseholdKey: false,
    readable: null,
    last4: null,
    verification: 'first_use',
    verificationNote: 'Saved locally, checked on first use.',
    hostConfigured: false,
    setup,
    ...overrides,
  };
}

export function searchSettings(overrides: Partial<WebSearchSettings> = {}): WebSearchSettings {
  return {
    provider: 'tavily',
    label: 'Tavily',
    price: '1,000 free searches a month, then $8 per 1,000.',
    storage: true,
    allowed: true,
    connected: false,
    usingHouseholdKey: false,
    readable: null,
    last4: null,
    verification: 'remote',
    verificationNote: 'Checked with Tavily before saving.',
    setup,
    exa: exaSettings(),
    routing: null,
    budget: { capMicros: null, spentMicros: 0, state: 'ok' },
    ...overrides,
  };
}
