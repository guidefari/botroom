import type { DatabaseSync } from 'node:sqlite';
import { Context, Effect, Exit, Layer, Schema } from 'effect';
import type {
  SearchAvailabilityValue,
  SearchRoutingPreferenceValue,
} from '../../contracts/index.ts';
import type { Credentials } from '../vault/index.ts';
import { SearchPreferenceError, readSearchPreference } from './search-preferences.ts';
import { resolveSearchPlan } from './search-plan.ts';
import type { SearchPlan } from './search-plan.ts';

export class SearchConfigurationError extends Schema.TaggedError<
  SearchConfigurationError,
  { readonly brand: unique symbol }
>()('SearchConfigurationError', {
  status: Schema.Finite,
  code: Schema.String,
  message: Schema.String,
}) {}

export type SearchPlanReader = (
  account: string,
) => Exit.Exit<SearchPlan | null, SearchConfigurationError>;

const preference = Effect.fn('SearchConfiguration.preference')(function* (
  db: DatabaseSync,
  account: string,
) {
  return yield* Effect.try({
    try: () => readSearchPreference(db, account),
    catch: (error) => {
      if (error instanceof SearchPreferenceError) {
        const { status, code, message } = error;
        return new SearchConfigurationError({ status, code, message });
      }
      return new SearchConfigurationError({
        status: 503,
        code: 'search_configuration_unavailable',
        message: 'Couldn’t load your web search configuration. Try again.',
      });
    },
  });
});

export function legacySearchPlanReader(db: DatabaseSync): SearchPlanReader {
  return (account) =>
    Effect.runSyncExit(
      preference(db, account).pipe(
        Effect.map((saved): SearchPlan | null =>
          saved
            ? { mode: 'explicit', strategy: saved.strategy, order: saved.order, hostExa: false }
            : null,
        ),
      ),
    );
}

export class SearchConfiguration extends Context.Service<
  SearchConfiguration,
  {
    readonly availability: (
      account: string,
      hostExaConfigured: boolean,
    ) => Effect.Effect<SearchAvailabilityValue>;
    readonly preference: (
      account: string,
    ) => Effect.Effect<SearchRoutingPreferenceValue | null, SearchConfigurationError>;
    readonly plan: (
      account: string,
      hostExaConfigured: boolean,
    ) => Effect.Effect<SearchPlan, SearchConfigurationError>;
  }
>()('botroom/SearchConfiguration') {}

export function searchConfigurationLayer({
  db,
  credentials,
}: {
  readonly db: DatabaseSync;
  readonly credentials: Pick<Credentials, 'forAccount'>;
}): Layer.Layer<SearchConfiguration> {
  const availability = (
    account: string,
    provider: 'tavily' | 'exa',
  ): SearchAvailabilityValue['tavily'] => {
    const { credential } = credentials.forAccount(account, provider);
    if (!credential) return { status: 'missing' };
    try {
      if (credential.get()?.trim()) return { status: 'available' };
    } catch {
      return { status: 'unreadable' };
    }
    return { status: 'missing' };
  };

  const readAvailability = Effect.fn('SearchConfiguration.availability')(
    (account: string, hostExaConfigured: boolean) =>
      Effect.sync((): SearchAvailabilityValue => ({
        tavily: availability(account, 'tavily'),
        exa: hostExaConfigured ? { status: 'available' } : availability(account, 'exa'),
      })),
  );
  const service = SearchConfiguration.of({
    availability: readAvailability,
    preference: (account) => preference(db, account),
    plan: Effect.fn('SearchConfiguration.plan')(function* (account, hostExaConfigured) {
      const saved = yield* preference(db, account);
      const available = yield* readAvailability(account, hostExaConfigured);
      return resolveSearchPlan(saved, available, hostExaConfigured);
    }),
  });
  return Layer.succeed(SearchConfiguration, service);
}
