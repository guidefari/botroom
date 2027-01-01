import type { DatabaseSync } from 'node:sqlite';
import { Context, Effect, Layer, Schema } from 'effect';
import type {
  SearchAvailabilityValue,
  SearchRoutingPreferenceValue,
} from '../../contracts/index.ts';
import type { Credentials } from '../vault/index.ts';
import { SearchPreferenceError, readSearchPreference } from './search-preferences.ts';

export class SearchConfigurationError extends Schema.TaggedError<
  SearchConfigurationError,
  { readonly brand: unique symbol }
>()('SearchConfigurationError', {
  status: Schema.Finite,
  code: Schema.String,
  message: Schema.String,
}) {}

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

  return Layer.succeed(
    SearchConfiguration,
    SearchConfiguration.of({
      availability: Effect.fn('SearchConfiguration.availability')((account, hostExaConfigured) =>
        Effect.sync(() => ({
          tavily: availability(account, 'tavily'),
          exa: hostExaConfigured ? { status: 'available' } : availability(account, 'exa'),
        })),
      ),
      preference: Effect.fn('SearchConfiguration.preference')(function* (account) {
        return yield* Effect.try({
          try: () => readSearchPreference(db, account),
          catch: (error) => {
            if (error instanceof SearchPreferenceError) {
              return new SearchConfigurationError({
                status: error.status,
                code: error.code,
                message: error.message,
              });
            }
            return new SearchConfigurationError({
              status: 503,
              code: 'search_configuration_unavailable',
              message: 'Couldn’t load your web search configuration. Try again.',
            });
          },
        });
      }),
    }),
  );
}
