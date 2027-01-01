import { Match, Schema } from 'effect';
import type {
  SearchAvailabilityValue,
  SearchRoutingPreferenceValue,
} from '../../contracts/index.ts';

import { SearchRoutingPreference } from './search-routing.ts';

export type { PublicSearchProvider as SearchPlanProvider } from './search-routing.ts';
const Tavily = Schema.Literal('tavily');
const Exa = Schema.Literal('exa');
const AutomaticOrder = Schema.Union([
  Schema.Tuple([]),
  Schema.Tuple([Tavily]),
  Schema.Tuple([Exa]),
  Schema.Tuple([Tavily, Exa]),
]);
export const SearchPlan = Schema.Union([
  Schema.Struct({
    mode: Schema.tag('automatic'),
    strategy: Schema.Literal('priority'),
    order: AutomaticOrder,
    hostExa: Schema.Literal(false),
  }),
  Schema.Struct({
    mode: Schema.tag('automatic'),
    strategy: Schema.Literal('priority'),
    order: Schema.Union([Schema.Tuple([]), Schema.Tuple([Tavily])]),
    hostExa: Schema.Literal(true),
  }),
  Schema.Struct({
    mode: Schema.tag('explicit'),
    ...SearchRoutingPreference.fields,
    hostExa: Schema.Literal(false),
  }),
]);
export type SearchPlan = Schema.Schema.Type<typeof SearchPlan>;

export function resolveSearchPlan(
  preference: SearchRoutingPreferenceValue | null,
  availability: SearchAvailabilityValue,
  hostExa = false,
): SearchPlan {
  if (preference) {
    return {
      mode: 'explicit',
      strategy: preference.strategy,
      order: [...preference.order],
      hostExa: false,
    };
  }
  const tavily = availability.tavily.status === 'available';
  if (hostExa)
    return {
      mode: 'automatic',
      strategy: 'priority',
      order: tavily ? ['tavily'] : [],
      hostExa: true,
    };
  const exa = availability.exa.status === 'available';
  const order = Match.value({ tavily, exa }).pipe(
    Match.withReturnType<Schema.Schema.Type<typeof AutomaticOrder>>(),
    Match.when({ tavily: true, exa: true }, () => ['tavily', 'exa']),
    Match.when({ tavily: true }, () => ['tavily']),
    Match.when({ exa: true }, () => ['exa']),
    Match.orElse(() => []),
  );
  return { mode: 'automatic', strategy: 'priority', order, hostExa };
}

export function searchPlanKey(plan: SearchPlan): string {
  return JSON.stringify([plan.mode, plan.strategy, plan.order, plan.hostExa]);
}
