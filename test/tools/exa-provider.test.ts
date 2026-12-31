import test from 'node:test';
import assert from 'node:assert/strict';
import { Cause, Deferred, Effect, Exit, Fiber, Redacted } from 'effect';
import { PersonalSpendHolds } from '../../server/spend/index.ts';
import {
  EXA_API_BASE,
  EXA_SEARCH,
  EXA_SEARCH_LIMITS,
  ExaSearch,
  exaSearchFromEnv,
} from '../../server/tools/exa-search.ts';
import type { ExaFetch } from '../../server/tools/exa-search.ts';
import {
  ExaDecodeError,
  ExaHttpError,
  ExaProvider,
  ExaRateLimitError,
  ExaRejectedError,
  ExaTimeoutError,
  ExaTransportError,
} from '../../server/tools/exa-provider.ts';
import type {
  ExaProviderConfig,
  ExaProviderError,
  ExaSearchRequest,
} from '../../server/tools/exa-provider.ts';
import type { CheckedQuery, ProviderResult } from '../../server/tools/web-search-query.ts';

const FIXED_NOW = Date.UTC(2026, 11, 17, 12, 0, 0);

const SAMPLE_QUERY: CheckedQuery = {
  query: 'Effect 4 typed errors',
  freshness: 'week',
  site: 'effect.website',
  maxResults: 4,
};

type RecordedCall = {
  readonly url: string;
  readonly method: string | undefined;
  readonly redirect: RequestRedirect | undefined;
  readonly apiKey: string | null;
  readonly contentType: string | null;
  readonly userAgent: string | null;
  readonly body: unknown;
};

function requestUrlOf(input: Parameters<ExaFetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function createRecordingFetch(
  handler: (
    call: RecordedCall,
    init: RequestInit | undefined,
    index: number,
  ) => Promise<Response> | Response,
): { readonly calls: RecordedCall[]; readonly fetch: ExaFetch } {
  const calls: RecordedCall[] = [];
  const fetch: ExaFetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    const call: RecordedCall = {
      url: requestUrlOf(input),
      method: init?.method,
      redirect: init?.redirect,
      apiKey: headers.get('x-api-key'),
      contentType: headers.get('content-type'),
      userAgent: headers.get('user-agent'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    };
    const index = calls.length;
    calls.push(call);
    return handler(call, init, index);
  };
  return { calls, fetch };
}

function searchEffect(request: ExaSearchRequest, config?: ExaProviderConfig) {
  return Effect.gen(function* () {
    const provider = yield* ExaProvider;
    return yield* provider.search(request);
  }).pipe(Effect.provide(ExaProvider.layer(config)));
}

function runExit(
  request: ExaSearchRequest,
  config?: ExaProviderConfig,
): Promise<Exit.Exit<ProviderResult[], ExaProviderError>> {
  return Effect.runPromiseExit(searchEffect(request, config));
}

function unwrapFailure<A>(exit: Exit.Exit<A, ExaProviderError>): ExaProviderError {
  assert.equal(Exit.isFailure(exit), true);
  if (!Exit.isFailure(exit)) throw new Error('Expected failure exit');
  const error = Cause.findErrorOption(exit.cause);
  assert.equal(error._tag, 'Some');
  if (error._tag !== 'Some') throw new Error('Expected typed failure in cause');
  return error.value;
}

function createTrackableResponse(
  chunks: ReadonlyArray<Uint8Array>,
  init: ResponseInit = { status: 200 },
): { readonly response: Response; readonly wasCancelled: () => boolean } {
  let cancelled = false;
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[index];
      if (next === undefined) {
        controller.close();
        return;
      }
      index += 1;
      controller.enqueue(next);
    },
    cancel() {
      cancelled = true;
    },
  });
  return { response: new Response(stream, init), wasCancelled: () => cancelled };
}

test('ExaProvider maps request, decodes ProviderResult[], and supports snippet fallbacks', async () => {
  const recorder = createRecordingFetch(() =>
    Response.json({
      requestId: 'req-123',
      costDollars: { total: 0.005 },
      results: [
        {
          id: 'doc-1',
          url: 'https://effect.website/docs/errors',
          title: 'Typed Errors',
          publishedDate: '2026-12-15T00:00:00.000Z',
          highlights: ['  first   line ', '', 'second line'],
          summary: 'ignored because highlights win',
          score: 0.99,
        },
        {
          url: 'https://effect.website/docs/schema',
          title: 'Schema Guide',
          publishedDate: null,
          summary: '  summary   snippet ',
        },
        {
          url: 'https://effect.website/docs/layers',
          title: 'Layers',
          text: '  body   text ',
        },
        {
          url: 'https://effect.website/docs/empty',
          title: 'Empty',
        },
      ],
    }),
  );

  const results = await Effect.runPromise(
    searchEffect(
      { apiKey: Redacted.make('  exa-account-a-key  '), query: SAMPLE_QUERY },
      { base: `${EXA_API_BASE}/`, fetch: recorder.fetch, now: () => FIXED_NOW },
    ),
  );

  assert.equal(recorder.calls.length, 1);
  assert.equal(recorder.calls[0]?.url, `${EXA_API_BASE}/search`);
  assert.equal(recorder.calls[0]?.method, 'POST');
  assert.equal(recorder.calls[0]?.redirect, 'manual');
  assert.equal(recorder.calls[0]?.apiKey, 'exa-account-a-key');
  assert.equal(recorder.calls[0]?.contentType, 'application/json');
  assert.equal(recorder.calls[0]?.userAgent, 'botroom/1.0');
  assert.deepEqual(recorder.calls[0]?.body, {
    query: 'Effect 4 typed errors',
    numResults: 4,
    contents: { highlights: { maxCharacters: EXA_SEARCH_LIMITS.highlightChars } },
    includeDomains: ['effect.website'],
    startPublishedDate: '2026-12-10T12:00:00.000Z',
  });

  assert.deepEqual(results, [
    {
      url: 'https://effect.website/docs/errors',
      title: 'Typed Errors',
      published_date: '2026-12-15T00:00:00.000Z',
      content: 'first line ... second line',
    },
    {
      url: 'https://effect.website/docs/schema',
      title: 'Schema Guide',
      published_date: null,
      content: 'summary snippet',
    },
    {
      url: 'https://effect.website/docs/layers',
      title: 'Layers',
      published_date: undefined,
      content: 'body text',
    },
    {
      url: 'https://effect.website/docs/empty',
      title: 'Empty',
      published_date: undefined,
      content: '',
    },
  ]);
});

test('ExaProvider isolates per-call credentials with no shared account cache and no hidden probes', async () => {
  const recorder = createRecordingFetch((call) =>
    Response.json({
      results: [
        {
          url: `https://example.test/${call.apiKey === 'key-account-1' ? 'one' : 'two'}`,
          title: call.apiKey === 'key-account-1' ? 'Account One' : 'Account Two',
          highlights: ['isolated'],
        },
      ],
    }),
  );

  const provider = ExaProvider.make({ fetch: recorder.fetch, now: () => FIXED_NOW });
  const first = await Effect.runPromise(
    provider.search({ apiKey: Redacted.make('key-account-1'), query: SAMPLE_QUERY }),
  );
  const second = await Effect.runPromise(
    provider.search({ apiKey: Redacted.make('key-account-2'), query: SAMPLE_QUERY }),
  );
  const third = await Effect.runPromise(
    provider.search({ apiKey: Redacted.make('key-account-1'), query: SAMPLE_QUERY }),
  );

  assert.equal(recorder.calls.length, 3);
  assert.deepEqual(
    recorder.calls.map((call) => call.url),
    [`${EXA_API_BASE}/search`, `${EXA_API_BASE}/search`, `${EXA_API_BASE}/search`],
  );
  assert.deepEqual(
    recorder.calls.map((call) => call.apiKey),
    ['key-account-1', 'key-account-2', 'key-account-1'],
  );
  assert.equal(first[0]?.url, 'https://example.test/one');
  assert.equal(second[0]?.url, 'https://example.test/two');
  assert.equal(third[0]?.url, 'https://example.test/one');
});

test('ExaProvider uses injected spend-hold-aware fetch once and keeps hold clean on pre-dispatch failures', async () => {
  const holds = new PersonalSpendHolds({ now: () => FIXED_NOW });
  const recorder = createRecordingFetch(() =>
    Response.json({
      results: [{ url: 'https://example.test/paid', title: 'Paid', highlights: ['ok'] }],
    }),
  );

  const okHold = holds.reserve({ account: 'acct-1', amountMicros: 5_000, resource: EXA_SEARCH });
  const results = await Effect.runPromise(
    searchEffect(
      {
        apiKey: Redacted.make('exa-key-paid'),
        query: SAMPLE_QUERY,
        fetch: okHold.fetch(recorder.fetch),
      },
      { now: () => FIXED_NOW },
    ),
  );
  okHold.finish({ complete: true, record: () => true });
  assert.equal(results.length, 1);
  assert.equal(recorder.calls.length, 1);
  assert.equal(holds.reserved.get('acct-1'), undefined);
  assert.equal(holds.unknown('acct-1').length, 0);

  const blankHold = holds.reserve({ account: 'acct-1', amountMicros: 5_000, resource: EXA_SEARCH });
  const blankExit = await runExit({
    apiKey: Redacted.make('   '),
    query: SAMPLE_QUERY,
    fetch: blankHold.fetch(recorder.fetch),
  });
  blankHold.finish();
  const blankError = unwrapFailure(blankExit);
  assert.equal(blankError instanceof ExaRejectedError, true);
  if (blankError instanceof ExaRejectedError) {
    assert.equal(blankError.reason, 'empty_key');
    assert.equal(blankError.status, undefined);
    assert.equal(blankError.retryable, false);
  }
  assert.equal(recorder.calls.length, 1);
  assert.equal(holds.reserved.get('acct-1'), undefined);
  assert.equal(holds.unknown('acct-1').length, 0);

  const preAborted = new AbortController();
  preAborted.abort(new DOMException('Stopped', 'AbortError'));
  const abortedHold = holds.reserve({
    account: 'acct-1',
    amountMicros: 5_000,
    resource: EXA_SEARCH,
  });
  const abortedExit = await runExit({
    apiKey: Redacted.make('exa-key-paid'),
    query: SAMPLE_QUERY,
    signal: preAborted.signal,
    fetch: abortedHold.fetch(recorder.fetch),
  });
  abortedHold.finish();
  assert.equal(Exit.isFailure(abortedExit), true);
  if (Exit.isFailure(abortedExit)) {
    assert.equal(Cause.hasInterruptsOnly(abortedExit.cause), true);
  }
  assert.equal(recorder.calls.length, 1);
  assert.equal(holds.reserved.get('acct-1'), undefined);
  assert.equal(holds.unknown('acct-1').length, 0);
});

test('ExaProvider classifies 401/403 rejection, 429 rate limit, and non-2xx HTTP errors with body cancellation', async () => {
  const rejected401 = createTrackableResponse([new TextEncoder().encode('{"error":"bad"}')], {
    status: 401,
  });
  const err401 = unwrapFailure(
    await runExit({
      apiKey: Redacted.make('bad-key'),
      query: SAMPLE_QUERY,
      fetch: async () => rejected401.response,
    }),
  );
  assert.equal(err401 instanceof ExaRejectedError, true);
  if (err401 instanceof ExaRejectedError) {
    assert.equal(err401.reason, 'unauthorized');
    assert.equal(err401.status, 401);
    assert.equal(err401.retryable, false);
  }
  assert.equal(rejected401.wasCancelled(), true);

  const rejected403 = createTrackableResponse([new TextEncoder().encode('forbidden')], {
    status: 403,
  });
  const err403 = unwrapFailure(
    await runExit({
      apiKey: Redacted.make('forbidden-key'),
      query: SAMPLE_QUERY,
      fetch: async () => rejected403.response,
    }),
  );
  assert.equal(err403 instanceof ExaRejectedError, true);
  if (err403 instanceof ExaRejectedError) {
    assert.equal(err403.reason, 'forbidden');
    assert.equal(err403.status, 403);
    assert.equal(err403.retryable, false);
  }
  assert.equal(rejected403.wasCancelled(), true);

  const rateLimitedSeconds = createTrackableResponse([new TextEncoder().encode('slow down')], {
    status: 429,
    headers: { 'retry-after': '7' },
  });
  const err429Seconds = unwrapFailure(
    await runExit(
      {
        apiKey: Redacted.make('key-429'),
        query: SAMPLE_QUERY,
        fetch: async () => rateLimitedSeconds.response,
      },
      { now: () => FIXED_NOW },
    ),
  );
  assert.equal(err429Seconds instanceof ExaRateLimitError, true);
  if (err429Seconds instanceof ExaRateLimitError) {
    assert.equal(err429Seconds.status, 429);
    assert.equal(err429Seconds.retryAfterMs, 7_000);
    assert.equal(err429Seconds.retryable, true);
  }
  assert.equal(rateLimitedSeconds.wasCancelled(), true);

  const retryDate = new Date(FIXED_NOW + 15_000).toUTCString();
  const err429Date = unwrapFailure(
    await runExit(
      {
        apiKey: Redacted.make('key-429'),
        query: SAMPLE_QUERY,
        fetch: async () =>
          new Response('slow down', { status: 429, headers: { 'retry-after': retryDate } }),
      },
      { now: () => FIXED_NOW },
    ),
  );
  assert.equal(err429Date instanceof ExaRateLimitError, true);
  if (err429Date instanceof ExaRateLimitError) {
    assert.equal(err429Date.retryAfterMs, 15_000);
  }

  const httpCases: ReadonlyArray<readonly [number, boolean]> = [
    [302, false],
    [402, false],
    [503, true],
  ];
  for (const [status, retryable] of httpCases) {
    const err = unwrapFailure(
      await runExit({
        apiKey: Redacted.make(`key-${status}`),
        query: SAMPLE_QUERY,
        fetch: async () =>
          new Response('error', {
            status,
            headers: status === 302 ? { location: 'https://evil.example/steal' } : {},
          }),
      }),
    );
    assert.equal(err instanceof ExaHttpError, true);
    if (err instanceof ExaHttpError) {
      assert.equal(err.status, status);
      assert.equal(err.retryable, retryable);
    }
  }
});

test('ExaProvider classifies transport failures and never leaks secrets into errors', async () => {
  const secret = 'exa-super-secret-value-987654321';
  const foreignToken = 'ProxyDiagToken_12345';

  const requestExit = await runExit({
    apiKey: Redacted.make(secret),
    query: SAMPLE_QUERY,
    fetch: async () => {
      const error = new TypeError(`Proxy failed sending x-api-key=${secret}`);
      error.name = foreignToken;
      throw error;
    },
  });
  const requestError = unwrapFailure(requestExit);
  assert.equal(requestError instanceof ExaTransportError, true);
  if (requestError instanceof ExaTransportError) {
    assert.equal(requestError.operation, 'request');
    assert.equal(requestError.retryable, true);
  }
  assert.equal(JSON.stringify(requestError).includes(secret), false);
  assert.equal(JSON.stringify(requestError).includes(foreignToken), false);
  assert.equal(String(requestError).includes(secret), false);
  assert.equal(String(requestError).includes(foreignToken), false);
  if (Exit.isFailure(requestExit)) {
    assert.equal(Cause.pretty(requestExit.cause).includes(secret), false);
    assert.equal(Cause.pretty(requestExit.cause).includes(foreignToken), false);
  }

  const bodyStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"results":'));
    },
    pull(controller) {
      const error = new TypeError(`socket reset ${secret}`);
      error.name = foreignToken;
      controller.error(error);
    },
  });
  const bodyError = unwrapFailure(
    await runExit({
      apiKey: Redacted.make(secret),
      query: SAMPLE_QUERY,
      fetch: async () => new Response(bodyStream, { status: 200 }),
    }),
  );
  assert.equal(bodyError instanceof ExaTransportError, true);
  if (bodyError instanceof ExaTransportError) {
    assert.equal(bodyError.operation, 'read_body');
    assert.equal(bodyError.retryable, true);
  }
  assert.equal(JSON.stringify(bodyError).includes(secret), false);
  assert.equal(JSON.stringify(bodyError).includes(foreignToken), false);
});

test('ExaProvider classifies request and body-read timeouts', async () => {
  const requestTimeout = unwrapFailure(
    await runExit(
      {
        apiKey: Redacted.make('key-timeout'),
        query: SAMPLE_QUERY,
        fetch: async (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          }),
      },
      { timeoutMs: 25 },
    ),
  );
  assert.equal(requestTimeout instanceof ExaTimeoutError, true);
  if (requestTimeout instanceof ExaTimeoutError) {
    assert.equal(requestTimeout.operation, 'request');
    assert.equal(requestTimeout.timeoutMs, 25);
    assert.equal(requestTimeout.retryable, true);
  }

  const stalled = createStalledStream();
  const bodyTimeout = unwrapFailure(
    await runExit(
      {
        apiKey: Redacted.make('key-timeout'),
        query: SAMPLE_QUERY,
        fetch: async () => new Response(stalled.stream, { status: 200 }),
      },
      { timeoutMs: 25 },
    ),
  );
  assert.equal(bodyTimeout instanceof ExaTimeoutError, true);
  if (bodyTimeout instanceof ExaTimeoutError) {
    assert.equal(bodyTimeout.operation, 'read_body');
    assert.equal(bodyTimeout.timeoutMs, 25);
    assert.equal(bodyTimeout.retryable, true);
  }
  assert.equal(stalled.wasCancelled(), true);

  const fractionalResults = await Effect.runPromise(
    searchEffect(
      {
        apiKey: Redacted.make('key-fractional'),
        query: SAMPLE_QUERY,
        fetch: async () =>
          Response.json({
            results: [{ url: 'https://example.test/ok', title: 'OK', highlights: ['fine'] }],
          }),
      },
      { timeoutMs: 0.5, maxBytes: 0.5 },
    ),
  );
  assert.equal(fractionalResults.length, 1);
});

test('ExaProvider enforces response byte limits and classifies decode failures', async () => {
  const emptyBodyError = unwrapFailure(
    await runExit({
      apiKey: Redacted.make('key-decode'),
      query: SAMPLE_QUERY,
      fetch: async () => new Response(null, { status: 200 }),
    }),
  );
  assert.equal(emptyBodyError instanceof ExaDecodeError, true);
  if (emptyBodyError instanceof ExaDecodeError) {
    assert.equal(emptyBodyError.reason, 'empty_body');
  }

  const declaredOversize = createTrackableResponse([new TextEncoder().encode('{"results":[]}')], {
    status: 200,
    headers: { 'content-length': '200' },
  });
  const declaredError = unwrapFailure(
    await runExit(
      {
        apiKey: Redacted.make('key-decode'),
        query: SAMPLE_QUERY,
        fetch: async () => declaredOversize.response,
      },
      { maxBytes: 64 },
    ),
  );
  assert.equal(declaredError instanceof ExaDecodeError, true);
  if (declaredError instanceof ExaDecodeError) {
    assert.equal(declaredError.reason, 'response_too_large');
    assert.equal(declaredError.maxBytes, 64);
    assert.equal(declaredError.receivedBytes, 200);
    assert.equal(declaredError.retryable, false);
  }
  assert.equal(declaredOversize.wasCancelled(), true);

  const streamedOversize = createTrackableResponse([
    new Uint8Array(40),
    new Uint8Array(40),
    new Uint8Array(40),
  ]);
  const streamedError = unwrapFailure(
    await runExit(
      {
        apiKey: Redacted.make('key-decode'),
        query: SAMPLE_QUERY,
        fetch: async () => streamedOversize.response,
      },
      { maxBytes: 64 },
    ),
  );
  assert.equal(streamedError instanceof ExaDecodeError, true);
  if (streamedError instanceof ExaDecodeError) {
    assert.equal(streamedError.reason, 'response_too_large');
    assert.equal(streamedError.maxBytes, 64);
    assert.equal(streamedError.receivedBytes, 80);
    assert.equal(streamedError.retryable, false);
  }
  assert.equal(streamedOversize.wasCancelled(), true);

  const badJsonError = unwrapFailure(
    await runExit({
      apiKey: Redacted.make('key-decode'),
      query: SAMPLE_QUERY,
      fetch: async () => new Response('<html>not json</html>', { status: 200 }),
    }),
  );
  assert.equal(badJsonError instanceof ExaDecodeError, true);
  if (badJsonError instanceof ExaDecodeError) {
    assert.equal(badJsonError.reason, 'invalid_json');
    assert.equal(badJsonError.retryable, true);
  }

  for (const invalidPayload of [{}, [], null, { results: 'wrong' }, { results: [null] }]) {
    const shapeError = unwrapFailure(
      await runExit({
        apiKey: Redacted.make('key-decode'),
        query: SAMPLE_QUERY,
        fetch: async () => Response.json(invalidPayload),
      }),
    );
    assert.equal(shapeError instanceof ExaDecodeError, true);
    if (shapeError instanceof ExaDecodeError) {
      assert.equal(shapeError.reason, 'invalid_payload');
      assert.equal(shapeError.retryable, false);
    }
  }
});

test('ExaProvider preserves AbortSignal cancellation and Effect fiber interruption', async () => {
  const controller = new AbortController();
  let fetchSawAbort = false;
  const started = Deferred.makeUnsafe<void>();

  const abortFiber = Effect.runFork(
    searchEffect({
      apiKey: Redacted.make('key-cancel'),
      query: SAMPLE_QUERY,
      signal: controller.signal,
      fetch: async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          Effect.runSync(Deferred.succeed(started, undefined));
          init?.signal?.addEventListener(
            'abort',
            () => {
              fetchSawAbort = true;
              reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        }),
    }),
  );

  await Effect.runPromise(Deferred.await(started));
  controller.abort(new DOMException('User cancelled', 'AbortError'));
  const abortExit = await Effect.runPromise(Fiber.await(abortFiber));
  assert.equal(fetchSawAbort, true);
  assert.equal(Exit.isFailure(abortExit), true);
  if (Exit.isFailure(abortExit)) {
    assert.equal(Cause.hasInterruptsOnly(abortExit.cause), true);
  }

  let fiberFetchAborted = false;
  const fiberStarted = Deferred.makeUnsafe<void>();
  const interruptibleFiber = Effect.runFork(
    searchEffect({
      apiKey: Redacted.make('key-interrupt'),
      query: SAMPLE_QUERY,
      fetch: async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          Effect.runSync(Deferred.succeed(fiberStarted, undefined));
          init?.signal?.addEventListener(
            'abort',
            () => {
              fiberFetchAborted = true;
              reject(init.signal?.reason ?? new DOMException('Interrupted', 'AbortError'));
            },
            { once: true },
          );
        }),
    }),
  );

  await Effect.runPromise(Deferred.await(fiberStarted));
  await Effect.runPromise(Fiber.interrupt(interruptibleFiber));
  assert.equal(fiberFetchAborted, true);

  const streamController = new AbortController();
  const streamStarted = Deferred.makeUnsafe<void>();
  let streamCancelled = false;
  const hangingStream = new ReadableStream<Uint8Array>({
    pull() {
      Effect.runSync(Deferred.succeed(streamStarted, undefined));
      return new Promise<void>(() => {});
    },
    cancel() {
      streamCancelled = true;
    },
  });

  const streamFiber = Effect.runFork(
    searchEffect({
      apiKey: Redacted.make('key-stream-abort'),
      query: SAMPLE_QUERY,
      signal: streamController.signal,
      fetch: async () => new Response(hangingStream, { status: 200 }),
    }),
  );

  await Effect.runPromise(Deferred.await(streamStarted));
  streamController.abort(new DOMException('Stream cancelled', 'AbortError'));
  const streamExit = await Effect.runPromise(Fiber.await(streamFiber));
  assert.equal(streamCancelled, true);
  assert.equal(Exit.isFailure(streamExit), true);
  if (Exit.isFailure(streamExit)) {
    assert.equal(Cause.hasInterruptsOnly(streamExit.cause), true);
  }
});

function createStalledStream(): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly wasCancelled: () => boolean;
} {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull() {
      return new Promise<void>(() => {});
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, wasCancelled: () => cancelled };
}

test('ExaProvider never hangs on late response or body-read abort and timeout races', async () => {
  const lateTimeout = createStalledStream();
  const lateTimeoutExit = await runExit(
    {
      apiKey: Redacted.make('key-race-timeout'),
      query: SAMPLE_QUERY,
      fetch: async (_input, init) =>
        new Promise<Response>((resolve) => {
          init?.signal?.addEventListener(
            'abort',
            () => resolve(new Response(lateTimeout.stream, { status: 200 })),
            { once: true },
          );
        }),
    },
    { timeoutMs: 20 },
  );
  const lateTimeoutError = unwrapFailure(lateTimeoutExit);
  assert.equal(lateTimeoutError instanceof ExaTimeoutError, true);
  if (lateTimeoutError instanceof ExaTimeoutError) {
    assert.equal(lateTimeoutError.operation, 'request');
    assert.equal(lateTimeoutError.timeoutMs, 20);
  }
  await Promise.resolve();
  assert.equal(lateTimeout.wasCancelled(), true);

  const raceController = new AbortController();
  const lateAbort = createStalledStream();
  const raceStarted = Deferred.makeUnsafe<void>();
  const lateAbortFiber = Effect.runFork(
    searchEffect({
      apiKey: Redacted.make('key-race-abort'),
      query: SAMPLE_QUERY,
      signal: raceController.signal,
      fetch: async (_input, init) =>
        new Promise<Response>((resolve) => {
          Effect.runSync(Deferred.succeed(raceStarted, undefined));
          init?.signal?.addEventListener(
            'abort',
            () => resolve(new Response(lateAbort.stream, { status: 200 })),
            { once: true },
          );
        }),
    }),
  );
  await Effect.runPromise(Deferred.await(raceStarted));
  raceController.abort(new DOMException('Late abort', 'AbortError'));
  const lateAbortExit = await Effect.runPromise(Fiber.await(lateAbortFiber));
  assert.equal(Exit.isFailure(lateAbortExit), true);
  if (Exit.isFailure(lateAbortExit)) {
    assert.equal(Cause.hasInterruptsOnly(lateAbortExit.cause), true);
  }
  await Promise.resolve();
  assert.equal(lateAbort.wasCancelled(), true);

  const readerRaceController = new AbortController();
  const readerRace = createStalledStream();
  const readerRaceResponse = new Response(readerRace.stream, { status: 200 });
  const rawBody = readerRaceResponse.body;
  let bodyReadOnce = false;
  Object.defineProperty(readerRaceResponse, 'body', {
    get() {
      if (bodyReadOnce) {
        readerRaceController.abort(new DOMException('Reader race', 'AbortError'));
      }
      bodyReadOnce = true;
      return rawBody;
    },
  });
  const readerRaceExit = await runExit({
    apiKey: Redacted.make('key-reader-race'),
    query: SAMPLE_QUERY,
    signal: readerRaceController.signal,
    fetch: async () => readerRaceResponse,
  });
  assert.equal(Exit.isFailure(readerRaceExit), true);
  if (Exit.isFailure(readerRaceExit)) {
    assert.equal(Cause.hasInterruptsOnly(readerRaceExit.cause), true);
  }
  assert.equal(readerRace.wasCancelled(), true);

  const ignoredSignalController = new AbortController();
  const ignoredStarted = Deferred.makeUnsafe<void>();
  const ignoredFiber = Effect.runFork(
    searchEffect({
      apiKey: Redacted.make('key-ignored-signal'),
      query: SAMPLE_QUERY,
      signal: ignoredSignalController.signal,
      fetch: async () => {
        Effect.runSync(Deferred.succeed(ignoredStarted, undefined));
        return new Promise<Response>(() => {});
      },
    }),
  );
  await Effect.runPromise(Deferred.await(ignoredStarted));
  ignoredSignalController.abort(new DOMException('Stop ignored fetch', 'AbortError'));
  const ignoredExit = await Effect.runPromise(Fiber.await(ignoredFiber));
  assert.equal(Exit.isFailure(ignoredExit), true);
  if (Exit.isFailure(ignoredExit)) {
    assert.equal(Cause.hasInterruptsOnly(ignoredExit.cause), true);
  }
});

test('exaSearchFromEnv trims keys and legacy ExaSearch leaves failures uncached and rethrows aborts', async () => {
  assert.equal(exaSearchFromEnv('   '), null);
  assert.equal(exaSearchFromEnv(undefined), null);

  let calls = 0;
  const legacy = exaSearchFromEnv('  legacy-exa-key  ', {
    fetch: async () => {
      calls += 1;
      if (calls === 1) return new Response('{}', { status: 503 });
      return Response.json({
        results: [{ url: 'https://example.test/legacy', title: 'Legacy', highlights: ['ok'] }],
      });
    },
    now: () => FIXED_NOW,
  });
  assert.equal(legacy instanceof ExaSearch, true);
  if (!legacy) throw new Error('Expected legacy ExaSearch instance');

  assert.equal(await legacy.search(SAMPLE_QUERY), null);
  const recovered = await legacy.search(SAMPLE_QUERY);
  assert.equal(recovered?.length, 1);
  assert.equal(calls, 2);

  const aborted = new AbortController();
  aborted.abort(new DOMException('Legacy abort', 'AbortError'));
  await assert.rejects(() => legacy.search(SAMPLE_QUERY, aborted.signal), { name: 'AbortError' });
});
