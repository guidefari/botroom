import { Context, Effect, Layer, Match, Redacted, Schema } from 'effect';
import { EXA_SEARCH, executeExaSearch, mapExaSearchItem } from './exa-search.ts';
import type { ExaFetch, ExaHttpFailure } from './exa-search.ts';
import type { CheckedQuery, ProviderResult } from './web-search-query.ts';

const ExaSearchItem = Schema.Struct({
  url: Schema.optionalKey(Schema.Unknown),
  title: Schema.optionalKey(Schema.Unknown),
  publishedDate: Schema.optionalKey(Schema.Unknown),
  highlights: Schema.optionalKey(Schema.Unknown),
  summary: Schema.optionalKey(Schema.Unknown),
  text: Schema.optionalKey(Schema.Unknown),
});

const ExaSearchResponse = Schema.Struct({
  results: Schema.Array(ExaSearchItem),
});

export class ExaRejectedError extends Schema.TaggedError<
  ExaRejectedError,
  { readonly brand: unique symbol }
>()('ExaRejectedError', {
  reason: Schema.Literals(['empty_key', 'unauthorized', 'forbidden']),
  status: Schema.optionalKey(Schema.Finite),
  retryable: Schema.Literal(false),
  message: Schema.String,
}) {}

export class ExaRateLimitError extends Schema.TaggedError<
  ExaRateLimitError,
  { readonly brand: unique symbol }
>()('ExaRateLimitError', {
  status: Schema.Literal(429),
  retryAfterMs: Schema.optionalKey(Schema.Finite),
  retryable: Schema.Literal(true),
  message: Schema.String,
}) {}

export class ExaTransportError extends Schema.TaggedError<
  ExaTransportError,
  { readonly brand: unique symbol }
>()('ExaTransportError', {
  operation: Schema.Literals(['request', 'read_body']),
  retryable: Schema.Literal(true),
  message: Schema.String,
}) {}

export class ExaTimeoutError extends Schema.TaggedError<
  ExaTimeoutError,
  { readonly brand: unique symbol }
>()('ExaTimeoutError', {
  operation: Schema.Literals(['request', 'read_body']),
  timeoutMs: Schema.Finite,
  retryable: Schema.Literal(true),
  message: Schema.String,
}) {}

export class ExaHttpError extends Schema.TaggedError<
  ExaHttpError,
  { readonly brand: unique symbol }
>()('ExaHttpError', {
  status: Schema.Finite,
  retryable: Schema.Boolean,
  message: Schema.String,
}) {}

export class ExaDecodeError extends Schema.TaggedError<
  ExaDecodeError,
  { readonly brand: unique symbol }
>()('ExaDecodeError', {
  reason: Schema.Literals(['empty_body', 'response_too_large', 'invalid_json', 'invalid_payload']),
  retryable: Schema.Boolean,
  message: Schema.String,
  maxBytes: Schema.optionalKey(Schema.Finite),
  receivedBytes: Schema.optionalKey(Schema.Finite),
}) {}

export type ExaProviderError =
  | ExaRejectedError
  | ExaRateLimitError
  | ExaTransportError
  | ExaTimeoutError
  | ExaHttpError
  | ExaDecodeError;

export interface ExaProviderConfig {
  readonly base?: string;
  readonly fetch?: ExaFetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

export interface ExaSearchRequest {
  readonly apiKey: Redacted.Redacted<string>;
  readonly query: CheckedQuery;
  readonly signal?: AbortSignal;
  readonly fetch?: ExaFetch;
}

export interface ExaProviderInterface {
  readonly id: typeof EXA_SEARCH;
  readonly search: (request: ExaSearchRequest) => Effect.Effect<ProviderResult[], ExaProviderError>;
}

const DECODE_MESSAGES: Readonly<
  Record<'empty_body' | 'response_too_large' | 'invalid_json', string>
> = {
  empty_body: 'Exa returned an empty response body.',
  response_too_large: 'Exa search response exceeded the byte limit.',
  invalid_json: 'Exa returned invalid JSON.',
};

function failHttpOutcome(failure: ExaHttpFailure): Effect.Effect<never, ExaProviderError> {
  return Match.value(failure).pipe(
    Match.when({ kind: 'aborted' }, () => Effect.interrupt),
    Match.when({ kind: 'rejected' }, (item) =>
      Effect.fail(
        new ExaRejectedError({
          reason: item.reason,
          retryable: false,
          message:
            item.reason === 'empty_key'
              ? 'Exa API key is missing.'
              : 'Exa did not accept the account API key.',
          ...(item.status !== undefined ? { status: item.status } : {}),
        }),
      ),
    ),
    Match.when({ kind: 'rate_limit' }, (item) =>
      Effect.fail(
        new ExaRateLimitError({
          status: item.status,
          retryable: true,
          message: 'Exa is rate limiting searches. Try again shortly.',
          ...(item.retryAfterMs !== undefined ? { retryAfterMs: item.retryAfterMs } : {}),
        }),
      ),
    ),
    Match.when({ kind: 'timeout' }, (item) =>
      Effect.fail(
        new ExaTimeoutError({
          operation: item.operation,
          timeoutMs: item.timeoutMs,
          retryable: true,
          message: `Exa did not answer within ${Math.max(1, Math.round(item.timeoutMs / 1000))} s.`,
        }),
      ),
    ),
    Match.when({ kind: 'transport' }, (item) =>
      Effect.fail(
        new ExaTransportError({
          operation: item.operation,
          retryable: true,
          message:
            item.operation === 'request'
              ? 'Could not reach Exa search.'
              : 'Failed while reading Exa search response.',
        }),
      ),
    ),
    Match.when({ kind: 'http' }, (item) =>
      Effect.fail(
        new ExaHttpError({
          status: item.status,
          retryable: item.retryable,
          message: `Exa answered with HTTP ${item.status}.`,
        }),
      ),
    ),
    Match.when({ kind: 'decode' }, (item) =>
      Effect.fail(
        new ExaDecodeError({
          reason: item.reason,
          retryable: item.reason === 'invalid_json' || item.reason === 'empty_body',
          message: DECODE_MESSAGES[item.reason],
          ...(item.maxBytes !== undefined ? { maxBytes: item.maxBytes } : {}),
          ...(item.receivedBytes !== undefined ? { receivedBytes: item.receivedBytes } : {}),
        }),
      ),
    ),
    Match.exhaustive,
  );
}

export class ExaProvider extends Context.Service<ExaProvider, ExaProviderInterface>()(
  '@botroom/tools/ExaProvider',
) {
  static make(config: ExaProviderConfig = {}): ExaProviderInterface {
    const search = Effect.fn('ExaProvider.search')(function* (request: ExaSearchRequest) {
      const activeFetch = request.fetch ?? config.fetch;
      const outcome = yield* Effect.tryPromise({
        try: (effectSignal) =>
          executeExaSearch({
            apiKey: Redacted.value(request.apiKey),
            query: request.query,
            signal: request.signal ? AbortSignal.any([effectSignal, request.signal]) : effectSignal,
            ...(config.base !== undefined ? { base: config.base } : {}),
            ...(activeFetch !== undefined ? { fetch: activeFetch } : {}),
            ...(config.now !== undefined ? { now: config.now } : {}),
            ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
            ...(config.maxBytes !== undefined ? { maxBytes: config.maxBytes } : {}),
          }),
        catch: () =>
          new ExaTransportError({
            operation: 'request',
            retryable: true,
            message: 'Could not reach Exa search.',
          }),
      });

      if (!outcome.ok) {
        return yield* failHttpOutcome(outcome.failure);
      }

      const decoded = yield* Schema.decodeUnknownEffect(ExaSearchResponse)(outcome.payload).pipe(
        Effect.mapError(
          () =>
            new ExaDecodeError({
              reason: 'invalid_payload',
              retryable: false,
              message: 'Exa returned an unexpected search response shape.',
            }),
        ),
      );

      return decoded.results.map(mapExaSearchItem);
    });

    return ExaProvider.of({
      id: EXA_SEARCH,
      search,
    });
  }

  static layer(config: ExaProviderConfig = {}): Layer.Layer<ExaProvider> {
    return Layer.sync(ExaProvider, () => ExaProvider.make(config));
  }
}
