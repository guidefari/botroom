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
    return {
      tone: 'online',
      words: 'Searching on the household’s shared key until you add your own.',
    };
  }
  if (data.connected) {
    if (data.readable === false) {
      return {
        tone: 'attention',
        words: hostConfigured
          ? 'Your saved key can’t be read. Remove it and add it again. Host-configured Exa applies to Automatic mode only.'
          : 'Your saved key can’t be read. Remove it and add it again.',
      };
    }
    const masked = safeLast4(data.last4) ?? '····';
    const sharing =
      data.householdCanUse === true
        ? 'Your household can use it until they add their own.'
        : 'Only your requests use it.';
    if (data.verification === 'first_use') {
      const note = data.verificationNote?.trim() || 'Saved locally, checked on first use.';
      const hostNote = hostConfigured ? ' Separate from the host-configured key.' : '';
      return {
        tone: 'attention',
        badge: 'Saved, unverified',
        words: `Key ending ${masked}. ${note} ${sharing}${hostNote}`,
      };
    }
    return {
      tone: 'online',
      words: `Key ending ${masked}. ${sharing}`,
    };
  }
  if (hostConfigured) {
    return {
      tone: 'off',
      words:
        'Configured on this server host for Automatic mode only. Add your own key to keep Exa requests on your account or use custom routes.',
    };
  }
  if (data.provider === 'exa') {
    return {
      tone: 'off',
      words: 'Connect a key to use this provider. Account keys are not shared with your household.',
    };
  }
  return { tone: 'off', words: 'Connect a key to use this provider.' };
}

export function searchSpend(budget: WebSearchSettings['budget']) {
  return budget.capMicros !== null
    ? `${formatMicros(budget.spentMicros)} of ${formatMicros(budget.capMicros)} this month`
    : `${formatMicros(budget.spentMicros)} this month, no limit`;
}
