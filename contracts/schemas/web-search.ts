import { z } from './schema.ts';
import { UnknownSpendHold } from './spend-holds.ts';
import type { WebSearch as WebSearchValue } from '../generated/api-types.generated.ts';

export const SearchProviderId = z.enum(['tavily', 'exa']);
export const SearchStrategy = z.enum(['priority', 'blend']);
export const SearchKeyVerification = z.enum(['remote', 'first_use']);
export const CORRUPT_SEARCH_PREFERENCE_CODE = 'corrupt_search_preference' as const;

type SearchProviderIdValue = z.infer<typeof SearchProviderId>;
type SearchProviderOrderValue =
  | [SearchProviderIdValue]
  | [SearchProviderIdValue, SearchProviderIdValue];

export const SearchRoutingPreference = z.strictObject({
  strategy: SearchStrategy,
  order: z
    .array(SearchProviderId)
    .min(1)
    .max(2)
    .refine(
      (order): order is SearchProviderOrderValue => new Set(order).size === order.length,
      'Choose distinct search providers.',
    ),
});
export type SearchRoutingPreferenceValue = z.infer<typeof SearchRoutingPreference>;

export const SearchProviderAvailability = z.strictObject({
  status: z.enum(['available', 'missing', 'unreadable']),
});
export const SearchAvailability = z.strictObject({
  tavily: SearchProviderAvailability,
  exa: SearchProviderAvailability,
});
export type SearchAvailabilityValue = z.infer<typeof SearchAvailability>;

export const WebSearchRoutingSet = z.strictObject({
  routing: SearchRoutingPreference.nullable(),
});

const WebSearchSetup = z.looseObject({
  keysUrl: z.string(),
  linkLabel: z.string(),
  steps: z.array(z.string()),
  cost: z.string(),
});

const WebSearchProviderFields = {
  provider: z.string(),
  label: z.string(),
  price: z.string(),
  storage: z.boolean(),
  allowed: z.boolean(),
  connected: z.boolean(),
  usingHouseholdKey: z.boolean(),
  readable: z.boolean().nullable(),
  last4: z.string().nullable(),
  householdCanUse: z.boolean().optional(),
  setup: WebSearchSetup,
};

export const WebSearchExa = z.looseObject({
  ...WebSearchProviderFields,
  verification: SearchKeyVerification,
  verificationNote: z.string(),
  hostConfigured: z.boolean(),
});

export const WebSearch = z.looseObject({
  treg: z
    .strictObject({
      connected: z.boolean(),
      enabled: z.boolean(),
      readable: z.boolean().nullable(),
      last4: z.string().nullable(),
    })
    .optional(),
  ...WebSearchProviderFields,
  verification: SearchKeyVerification.optional(),
  verificationNote: z.string().optional(),
  exa: WebSearchExa.optional(),
  routing: SearchRoutingPreference.nullable().optional(),
  availability: SearchAvailability.optional(),
  budget: z.looseObject({
    capMicros: z.number().nullable(),
    spentMicros: z.number(),
    state: z.string(),
  }),
  unknownHolds: z.array(UnknownSpendHold).optional(),
});

export function parseWebSearch(input: unknown): WebSearchValue {
  const result = WebSearch.safeParse(input);
  if (!result.success) throw new Error('Couldn’t load your web search settings. Try again.');
  return result.data;
}
