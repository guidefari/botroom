import type { WebSearchSettings } from './web-search-api';

type Provider = 'tavily' | 'exa';
type Status = 'available' | 'missing' | 'unreadable';
type Outcome = 'ready' | 'missing' | 'unavailable' | 'unreadable';

function status(data: WebSearchSettings, id: Provider, explicit: boolean): Status {
  if (explicit && id === 'exa') {
    const exa = data.exa;
    if (!exa?.connected) return 'missing';
    if (exa.readable === false) return 'unreadable';
  }
  const reported = data.availability?.[id].status;
  if (reported) return reported;
  if (id === 'tavily') {
    if (data.connected) return data.readable === false ? 'unreadable' : 'available';
    return data.usingHouseholdKey ? 'available' : 'missing';
  }
  const exa = data.exa;
  if (!exa) return 'missing';
  if (exa.hostConfigured) return 'available';
  if (exa.connected) return exa.readable === false ? 'unreadable' : 'available';
  return 'missing';
}

export function readSearchReadiness(data: WebSearchSettings): {
  provider: Provider;
  outcome: Outcome;
  choices: readonly Provider[];
} {
  const routing = data.routing;
  const items = (routing?.order ?? ['tavily', 'exa']).map((provider) => ({
    provider,
    status: status(data, provider, routing != null),
  }));
  const ready = items.find((item) => item.status === 'available');
  if (ready) return { provider: ready.provider, outcome: 'ready', choices: [] };
  const choices = items
    .filter(
      (item) => item.status === 'missing' && (item.provider !== 'exa' || data.exa !== undefined),
    )
    .map((item) => item.provider);
  const unreadable = items.find((item) => item.status === 'unreadable');
  if (unreadable) return { provider: unreadable.provider, outcome: 'unreadable', choices };
  if (routing) return { provider: routing.order[0], outcome: 'unavailable', choices };
  return { provider: 'tavily', outcome: 'missing', choices };
}
