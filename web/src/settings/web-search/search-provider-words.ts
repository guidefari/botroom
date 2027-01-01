import { formatMicros } from '@/data';
import type { Tone } from '@/forms';
import type { WebSearchExaSettings, WebSearchSettings } from '@/web-search';
import { safeLast4 } from './search-routing-model';

export type SearchProviderItem = WebSearchSettings | WebSearchExaSettings;

export const isHostConfigured = (data: SearchProviderItem): boolean => data.hostConfigured === true;

export const onHouseholdKey = (data: SearchProviderItem): boolean =>
  !!data.usingHouseholdKey && !data.connected;

export function searchProviderStatus(data: SearchProviderItem): {
  readonly tone: Tone;
  readonly words: string;
  readonly badge?: string;
} {
  const hostConfigured = isHostConfigured(data);
  if (onHouseholdKey(data)) {
    return { tone: 'online', words: 'Household key' };
  }
  if (data.connected) {
    if (data.readable === false) {
      return {
        tone: 'attention',
        words: hostConfigured
          ? 'Can’t read saved key. Host Exa works in Automatic only.'
          : 'Can’t read saved key. Replace or remove it.',
      };
    }
    const masked = safeLast4(data.last4) ?? '····';
    const sharing = data.householdCanUse === true ? ' · household can use' : '';
    if (data.verification === 'first_use') {
      const note = (
        data.verificationNote?.trim() || 'Saved locally, checked on first use.'
      ).replace(/\.$/, '');
      return {
        tone: 'attention',
        badge: 'Saved, unverified',
        words: `${note} · ending ${masked}${sharing}`,
      };
    }
    return { tone: 'online', words: `Connected · ending ${masked}${sharing}` };
  }
  if (hostConfigured) return { tone: 'off', words: 'Host key · Automatic only' };
  if (data.provider === 'exa') {
    return { tone: 'off', words: 'Not connected · not shared with household' };
  }
  return { tone: 'off', words: 'Not connected' };
}

export function searchSpend(budget: WebSearchSettings['budget']) {
  return budget.capMicros !== null
    ? `${formatMicros(budget.spentMicros)} of ${formatMicros(budget.capMicros)} this month`
    : `${formatMicros(budget.spentMicros)} this month, no limit`;
}
