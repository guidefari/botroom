import { Effect } from 'effect';
import { SearchConfiguration } from './search-configuration.ts';
import { searchPlanKey } from './search-plan.ts';
import { SearchDeniedError } from './search-routing.ts';
import { LIMITS } from './web-search-query.ts';
import type { CheckedQuery, SearchOutcome, SearchScope } from './web-search-query.ts';
import { fenceSafe } from '../trust/index.ts';

const PLAN_CHANGED =
  'Web search routing changed. Make this search again so its current providers can be checked.';

export function changedSearchPlan(checked: CheckedQuery): SearchOutcome {
  return {
    status: 'refused',
    query: fenceSafe(checked.query, LIMITS.queryChars),
    reason: 'policy',
    message: PLAN_CHANGED,
  };
}

export const prepareSearchPlan = Effect.fn('SearchConfiguration.preparePlan')(function* (
  account: string,
  scope: SearchScope,
  hostExa: boolean,
) {
  const configuration = yield* SearchConfiguration;
  const readPlan = configuration.plan(account, hostExa);
  const plan = yield* readPlan;
  const key = searchPlanKey(plan);
  if (scope.searchPlanKey !== undefined && scope.searchPlanKey !== key) {
    return yield* new SearchDeniedError({ reason: 'policy', message: PLAN_CHANGED });
  }
  const validate = readPlan.pipe(
    Effect.filterOrFail(
      (current) => searchPlanKey(current) === key,
      () => new SearchDeniedError({ reason: 'policy', message: PLAN_CHANGED }),
    ),
  );
  return { plan, validate };
});

export function recordSearchProviderUse(scope: SearchScope, provider: 'tavily' | 'exa'): boolean {
  if (scope.authorizeProvider && !scope.recordProviderUse) return false;
  return scope.recordProviderUse
    ? scope.recordProviderUse(provider)
    : scope.validateSearchPlan?.() !== false;
}
