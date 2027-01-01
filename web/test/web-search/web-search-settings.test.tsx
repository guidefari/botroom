import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import {
  CORRUPT_SEARCH_PREFERENCE_CODE,
  type SearchRoutingPreference,
  type WebSearchExaSettings,
  type WebSearchSettings,
} from '@/web-search';
import { WebSearchSection } from '@/settings/web-search/WebSearchSection';
import { renderInRouter, snapshot, stubFetch, v1Only, workspaceValue } from '../workspace/harness';

afterEach(() => {
  vi.unstubAllGlobals();
});

function exaPayload(overrides: Partial<WebSearchExaSettings> = {}): WebSearchExaSettings {
  return {
    provider: 'exa',
    label: 'Exa',
    price: '$10 in free monthly credits on Starter, then $7 per 1,000 Auto searches.',
    storage: true,
    allowed: true,
    connected: false,
    readable: null,
    last4: null,
    usingHouseholdKey: false,
    verification: 'first_use',
    verificationNote: 'Saved locally, checked on first use.',
    hostConfigured: false,
    setup: {
      keysUrl: 'https://dashboard.exa.ai/api-keys',
      linkLabel: 'Open dashboard.exa.ai',
      steps: [
        'Open dashboard.exa.ai and create a regular API key.',
        'Paste the key here. Botroom saves it locally and checks it on first use.',
      ],
      cost: '$10 in free monthly credits on Starter, then $7 per 1,000 Auto searches.',
    },
    ...overrides,
  };
}

function searchPayload(overrides: Partial<WebSearchSettings> = {}): WebSearchSettings {
  return {
    provider: 'tavily',
    label: 'Tavily',
    price: '1,000 free searches a month, then $8 per 1,000.',
    storage: true,
    allowed: true,
    connected: true,
    readable: true,
    last4: '1234',
    usingHouseholdKey: false,
    verification: 'remote',
    verificationNote: 'Checked with Tavily before saving.',
    setup: {
      keysUrl: 'https://app.tavily.com',
      linkLabel: 'Open app.tavily.com',
      steps: ['Open app.tavily.com and copy your key.'],
      cost: '1,000 free searches a month, then $8 per 1,000.',
    },
    exa: exaPayload(),
    routing: null,
    budget: { capMicros: 5_000_000, spentMicros: 1_250_000, state: 'ok' },
    treg: { connected: false, enabled: false, readable: null, last4: null },
    ...overrides,
  };
}

function corruptPreferenceResponse(
  message = 'Your saved web search routing preference can’t be read. Reset it to automatic to recover.',
) {
  return new Response(
    JSON.stringify({
      error: {
        code: 'unavailable',
        reason: CORRUPT_SEARCH_PREFERENCE_CODE,
        message,
        outcome: 'not_accepted',
        retryable: false,
      },
    }),
    { status: 503, headers: { 'Content-Type': 'application/json' } },
  );
}

function workspaceForAccount(context: string) {
  return workspaceValue(
    snapshot({
      attention: { context, chats: [], received: [], unread: [], items: [] },
    }),
  );
}

describe('WebSearchSection integration', () => {
  it('saves, replaces, and removes a personal Exa key while showing Automatic fallback and first-use verification', async () => {
    let state = searchPayload();
    const { posts } = stubFetch(
      v1Only((path, body) => {
        if (path === '/api/v1/web-search/key' && body && typeof body === 'object') {
          const payload = body as { provider?: string; key?: string };
          if (payload.provider === 'exa' && typeof payload.key === 'string') {
            state = searchPayload({
              exa: exaPayload({
                connected: true,
                readable: true,
                last4:
                  payload.key === 'exa-malformed-secret-should-redact'
                    ? 'exa-malformed-secret-should-redact'
                    : payload.key.slice(-4),
              }),
            });
          }
        }
        if (path === '/api/v1/web-search/key/remove' && body && typeof body === 'object') {
          const payload = body as { provider?: string };
          if (payload.provider === 'exa') {
            state = searchPayload();
          }
        }
        return state;
      }),
    );

    const { container } = await renderInRouter(<WebSearchSection />, workspaceForAccount('acct-1'));

    const connectExa = await screen.findByRole('button', { name: 'Connect Exa' });
    expect(screen.getByText(/\$1\.25 of \$5\.00 this month/)).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Use Treg' })).toBeTruthy();

    fireEvent.click(connectExa);
    const input = screen.getByLabelText('Exa API key', { selector: 'input' });
    expect(input.getAttribute('type')).toBe('password');
    expect(input.getAttribute('maxlength')).toBe('256');
    expect(screen.getByRole('button', { name: 'Connect' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save key' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check and save' })).toBeNull();
    expect(screen.getByText(/Botroom stores it encrypted without calling Exa yet/)).toBeTruthy();
    expect(
      screen.getByText(/Only your requests use it, and you’ll only see its last four characters\./),
    ).toBeTruthy();
    expect(
      screen.getByText(
        /When your bots use Exa, Exa receives the search query and bills your account according to your plan\./,
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Your search routing excludes Exa/)).toBeNull();
    expect(
      screen.getByText(
        'Each provider used receives the search query. Your Exa key stays private to your account.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Page text that comes back/)).toBeNull();

    fireEvent.change(input, { target: { value: 'exa_regular_key_9012' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    await screen.findByText(/Saved locally, checked on first use · ending 9012/);
    expect(screen.getByText('Saved, unverified')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Change routing' }).getAttribute('aria-expanded'),
    ).toBe('false');
    expect(
      screen.getByText('Tries Tavily first, then Exa. Exa is checked on first use.'),
    ).toBeTruthy();
    expect(posts().filter((call) => call.path === '/api/v1/web-search/routing')).toEqual([]);
    expect(container.textContent).not.toContain('exa_regular_key_9012');

    fireEvent.click(screen.getByRole('button', { name: 'Replace Exa key' }));
    expect(screen.queryByText(/When your bots use Exa/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open dashboard.exa.ai' })).toBeNull();
    const replaceInput = screen.getByLabelText('New Exa API key', { selector: 'input' });
    fireEvent.change(replaceInput, { target: { value: 'exa-malformed-secret-should-redact' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));

    await screen.findByText(/Saved locally, checked on first use · ending ····/);
    expect(container.textContent).not.toContain('exa-malformed-secret-should-redact');

    fireEvent.click(screen.getByRole('button', { name: 'Remove Exa key' }));
    expect(await screen.findByText('Remove your Exa key?')).toBeTruthy();
    expect(
      screen.getByText(/Other search settings and your spend history stay the same\./),
    ).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove key' }));

    await screen.findByRole('button', { name: 'Connect Exa' });
    expect(
      posts()
        .filter((call) => call.path.startsWith('/api/v1/web-search/key'))
        .map((call) => ({ path: call.path, body: call.body })),
    ).toEqual([
      { path: '/api/v1/web-search/key', body: { provider: 'exa', key: 'exa_regular_key_9012' } },
      {
        path: '/api/v1/web-search/key',
        body: { provider: 'exa', key: 'exa-malformed-secret-should-redact' },
      },
      { path: '/api/v1/web-search/key/remove', body: { provider: 'exa' } },
    ]);
  });

  it('shows host-configured Exa distinctly as Automatic-only and never ready for explicit account routes', async () => {
    let state = searchPayload({
      exa: exaPayload({ hostConfigured: true, connected: false }),
    });
    stubFetch(
      v1Only((path, body) => {
        if (path === '/api/v1/web-search/routing' && body && typeof body === 'object') {
          state = {
            ...state,
            routing: (body as { routing: SearchRoutingPreference | null }).routing,
          };
        }
        return state;
      }),
    );

    await renderInRouter(<WebSearchSection />, workspaceForAccount('acct-host'));

    expect(await screen.findByText('Host configured')).toBeTruthy();
    expect(screen.getByText('Host key · Automatic only')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Connect Exa' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Remove Exa key' })).toBeNull();
    expect(screen.getByText('Uses Tavily and host Exa, Automatic only.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Change routing' }));

    fireEvent.click(screen.getByRole('radio', { name: /Priority order/ }));
    expect(
      await screen.findByText('Exa has no usable key. Host Exa works in Automatic only.'),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: /Blend results/ }));
    expect(
      await screen.findByText(
        'Queries both ready providers in parallel. Only Tavily is used until Exa has a usable key. Host Exa works in Automatic only.',
      ),
    ).toBeTruthy();
  });

  it('preserves single-provider routing, handles async ordering with focus and error recovery, and resets to automatic', async () => {
    let state = searchPayload({
      exa: exaPayload({ connected: true, readable: true, last4: '8888' }),
      routing: { strategy: 'priority', order: ['exa'] },
    });
    let resolvePendingMove: ((value: unknown) => void) | null = null;
    let holdNextRouting = false;
    let failNextRouting = false;
    const { posts } = stubFetch(
      v1Only((path, body) => {
        if (path === '/api/v1/web-search/routing' && body && typeof body === 'object') {
          const next = (body as { routing: SearchRoutingPreference | null }).routing;
          if (failNextRouting) {
            failNextRouting = false;
            return new Response(
              JSON.stringify({
                error: { code: 'unavailable', message: 'Could not save routing right now.' },
              }),
              { status: 503, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (holdNextRouting) {
            holdNextRouting = false;
            return new Promise((resolve) => {
              resolvePendingMove = () => {
                state = { ...state, routing: next };
                resolve(state);
              };
            });
          }
          state = { ...state, routing: next };
        }
        return state;
      }),
    );

    await renderInRouter(<WebSearchSection />, workspaceForAccount('acct-routing'));
    fireEvent.click(await screen.findByRole('button', { name: 'Change routing' }));

    const singleRadio = await screen.findByRole('radio', { name: /One provider only/ });
    expect(singleRadio.getAttribute('aria-checked')).toBe('true');
    const singleGroup = screen.getByRole('radiogroup', { name: 'Only search with' });
    expect(
      within(singleGroup).getByRole('radio', { name: /Exa/ }).getAttribute('aria-checked'),
    ).toBe('true');
    expect(screen.queryByRole('list', { name: 'Search provider order' })).toBeNull();

    fireEvent.click(within(singleGroup).getByRole('radio', { name: /Tavily/ }));
    await waitFor(() => {
      expect(
        within(singleGroup)
          .getByRole('radio', { name: /Tavily/ })
          .getAttribute('aria-checked'),
      ).toBe('true');
      expect(
        screen.getByRole('radio', { name: /Priority order/ }).getAttribute('aria-disabled'),
      ).toBeNull();
    });

    fireEvent.click(screen.getByRole('radio', { name: /Priority order/ }));
    const moveExaUp = await screen.findByRole('button', { name: 'Move Exa up' });
    await waitFor(() => expect(moveExaUp.hasAttribute('disabled')).toBe(false));
    moveExaUp.focus();
    fireEvent.click(moveExaUp);

    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move Exa down' })),
    );
    expect(screen.getByText('Moved Exa to position 1 of 2.').getAttribute('role')).toBe('status');

    holdNextRouting = true;
    const moveTavilyUp = screen.getByRole('button', { name: 'Move Tavily up' });
    moveTavilyUp.focus();
    fireEvent.click(moveTavilyUp);

    expect(await screen.findByText('Saving search routing…')).toBeTruthy();
    const listWhileSaving = screen.getByRole('list', { name: 'Search provider order' });
    expect(within(listWhileSaving).getAllByRole('listitem')[0]?.textContent).toContain('Exa');

    act(() => {
      resolvePendingMove?.(null);
    });
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move Tavily down' })),
    );
    expect(screen.getByText('Moved Tavily to position 1 of 2.').getAttribute('role')).toBe(
      'status',
    );

    failNextRouting = true;
    const moveExaUpAgain = screen.getByRole('button', { name: 'Move Exa up' });
    moveExaUpAgain.focus();
    fireEvent.click(moveExaUpAgain);

    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Could not save routing right now.',
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move Exa up' }));
    expect(
      within(screen.getByRole('list', { name: 'Search provider order' })).getAllByRole(
        'listitem',
      )[0]?.textContent,
    ).toContain('Tavily');

    fireEvent.click(screen.getByRole('radio', { name: /Automatic \(default\)/ }));
    await waitFor(() =>
      expect(
        screen.getByRole('radio', { name: /Automatic \(default\)/ }).getAttribute('aria-checked'),
      ).toBe('true'),
    );

    expect(
      posts()
        .filter((call) => call.path === '/api/v1/web-search/routing')
        .map((call) => call.body),
    ).toEqual([
      { routing: { strategy: 'priority', order: ['tavily'] } },
      { routing: { strategy: 'priority', order: ['tavily', 'exa'] } },
      { routing: { strategy: 'priority', order: ['exa', 'tavily'] } },
      { routing: { strategy: 'priority', order: ['tavily', 'exa'] } },
      { routing: { strategy: 'priority', order: ['exa', 'tavily'] } },
      { routing: null },
    ]);
  });

  it('offers explicit reset on corrupt search preference even when stale cache is present', async () => {
    let corrupt = false;
    const recovered = searchPayload({
      routing: null,
      treg: { connected: true, enabled: true, readable: true, last4: '4321' },
    });
    const { posts } = stubFetch(
      v1Only((path, body) => {
        if (path === '/api/v1/web-search/routing' && body && typeof body === 'object') {
          if ((body as { routing: unknown }).routing === null) {
            corrupt = false;
            return recovered;
          }
        }
        if (corrupt) return corruptPreferenceResponse();
        return recovered;
      }),
    );

    const view = await renderInRouter(<WebSearchSection />, workspaceForAccount('acct-corrupt'));
    await screen.findByText(/Connected · ending 1234/);

    corrupt = true;
    await act(async () => {
      await view.client.refetchQueries({ queryKey: ['web-search'] });
    });

    expect(await screen.findByText('Saved search routing can’t be read')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Replace Tavily key' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Reset to automatic' }));

    await screen.findByText(/Connected · ending 1234/);
    expect(screen.getByText('Key ending 4321.')).toBeTruthy();
    expect(
      posts()
        .filter((call) => call.path === '/api/v1/web-search/routing')
        .map((call) => call.body),
    ).toEqual([{ routing: null }]);
  });

  it('isolates cached settings, open forms, and in-flight mutations across account switches', async () => {
    let activeAccount = 'acct-a';
    let resolveAccountASave: (() => void) | null = null;
    const accountAData = searchPayload({
      last4: '1111',
      routing: { strategy: 'priority', order: ['tavily'] },
    });
    const accountBData = searchPayload({
      last4: '2222',
      exa: exaPayload({ connected: true, readable: true, last4: '7777' }),
      routing: { strategy: 'priority', order: ['exa'] },
    });

    stubFetch(
      v1Only((path) => {
        if (path === '/api/v1/web-search/routing') {
          return new Promise((resolve) => {
            resolveAccountASave = () =>
              resolve(
                searchPayload({
                  last4: '1111',
                  routing: { strategy: 'blend', order: ['tavily', 'exa'] },
                }),
              );
          });
        }
        return activeAccount === 'acct-a' ? accountAData : accountBData;
      }),
    );

    const view = await renderInRouter(<WebSearchSection />, workspaceForAccount('acct-a'));
    await screen.findByText(/Connected · ending 1111/);
    fireEvent.click(screen.getByRole('button', { name: 'Change routing' }));

    fireEvent.click(screen.getByRole('button', { name: 'Connect Exa' }));
    expect(screen.getByLabelText('Exa API key', { selector: 'input' })).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /Blend results/ }));

    activeAccount = 'acct-b';
    view.update(workspaceForAccount('acct-b'));

    await screen.findByText(/Connected · ending 2222/);
    expect(screen.queryByLabelText('Exa API key', { selector: 'input' })).toBeNull();
    expect(screen.queryByText(/ending 1111/)).toBeNull();
    expect(screen.getByText('Only Exa')).toBeTruthy();
    expect(screen.getByText('Tavily excluded. Exa is checked on first use.')).toBeTruthy();

    act(() => {
      resolveAccountASave?.();
    });
    await waitFor(() =>
      expect(view.client.getQueryData(['web-search', 'acct-a'])).toMatchObject({
        routing: { strategy: 'blend', order: ['tavily', 'exa'] },
      }),
    );

    expect(screen.getByText(/Connected · ending 2222/)).toBeTruthy();
    expect(screen.getByText('Only Exa')).toBeTruthy();
  });

  it('unlocks routing controls when a successful save returns structurally identical cached data', async () => {
    let returnIdentical = true;
    const initial = searchPayload({
      exa: exaPayload({ connected: true, readable: true, last4: '8888' }),
      routing: { strategy: 'priority', order: ['tavily', 'exa'] },
    });
    const { posts } = stubFetch(
      v1Only((path, body) => {
        if (path === '/api/v1/web-search/routing' && body && typeof body === 'object') {
          if (returnIdentical) {
            returnIdentical = false;
            return initial;
          }
          return {
            ...initial,
            routing: (body as { routing: SearchRoutingPreference | null }).routing,
          };
        }
        return initial;
      }),
    );

    await renderInRouter(<WebSearchSection />, workspaceForAccount('acct-identical'));
    fireEvent.click(await screen.findByRole('button', { name: 'Change routing' }));

    const blendRadio = await screen.findByRole('radio', { name: /Blend results/ });
    fireEvent.click(blendRadio);

    await waitFor(() => expect(blendRadio.getAttribute('aria-disabled')).toBeNull());
    expect(screen.queryByText('Saving search routing…')).toBeNull();
    expect(screen.getByRole('radio', { name: /Priority order/ }).getAttribute('aria-checked')).toBe(
      'true',
    );

    fireEvent.click(blendRadio);
    await waitFor(() => expect(blendRadio.getAttribute('aria-checked')).toBe('true'));
    expect(
      posts()
        .filter((call) => call.path === '/api/v1/web-search/routing')
        .map((call) => call.body),
    ).toEqual([
      { routing: { strategy: 'blend', order: ['tavily', 'exa'] } },
      { routing: { strategy: 'blend', order: ['tavily', 'exa'] } },
    ]);
  });

  it('serializes slow key saves, Treg toggles, and routing edits so late responses cannot overwrite newer changes', async () => {
    let state = searchPayload({
      treg: { connected: true, enabled: false, readable: true, last4: '4321' },
    });
    let resolveTavilySave: (() => void) | null = null;
    let resolveTregToggle: (() => void) | null = null;
    const { posts } = stubFetch(
      v1Only((path, body) => {
        if (path === '/api/v1/web-search/key' && body && typeof body === 'object') {
          const payload = body as { provider?: string; key?: string; enabled?: boolean };
          if (payload.provider === 'tavily' && typeof payload.key === 'string') {
            const savedLast4 = payload.key.slice(-4);
            return new Promise((resolve) => {
              resolveTavilySave = () => {
                state = { ...state, last4: savedLast4 };
                resolve(state);
              };
            });
          }
          if (payload.provider === 'treg' && typeof payload.enabled === 'boolean') {
            const nextEnabled = payload.enabled;
            return new Promise((resolve) => {
              resolveTregToggle = () => {
                state = {
                  ...state,
                  treg: { connected: true, enabled: nextEnabled, readable: true, last4: '4321' },
                };
                resolve(state);
              };
            });
          }
        }
        if (path === '/api/v1/web-search/routing' && body && typeof body === 'object') {
          state = {
            ...state,
            routing: (body as { routing: SearchRoutingPreference | null }).routing,
          };
        }
        return state;
      }),
    );

    await renderInRouter(<WebSearchSection />, workspaceForAccount('acct-serial'));
    fireEvent.click(await screen.findByRole('button', { name: 'Change routing' }));

    fireEvent.click(await screen.findByRole('button', { name: 'Replace Tavily key' }));
    fireEvent.change(screen.getByLabelText('New Tavily API key', { selector: 'input' }), {
      target: { value: 'tvly-delayed-key-9999' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Check and save' }));

    const blendRadio = screen.getByRole('radio', { name: /Blend results/ });
    const tregSwitch = screen.getByRole('switch', { name: 'Use Treg' });
    const addExaButton = screen.getByRole('button', { name: 'Connect Exa' });

    await waitFor(() => {
      expect(blendRadio.getAttribute('aria-disabled')).toBe('true');
      expect(tregSwitch.hasAttribute('disabled')).toBe(true);
      expect(addExaButton.hasAttribute('disabled')).toBe(true);
    });

    fireEvent.click(blendRadio);
    fireEvent.click(tregSwitch);
    expect(posts().filter((call) => call.path === '/api/v1/web-search/routing')).toEqual([]);

    act(() => {
      resolveTavilySave?.();
    });
    await screen.findByText(/Connected · ending 9999/);
    await waitFor(() => expect(blendRadio.getAttribute('aria-disabled')).toBeNull());

    fireEvent.click(tregSwitch);
    await waitFor(() => {
      expect(blendRadio.getAttribute('aria-disabled')).toBe('true');
      expect(screen.getByRole('button', { name: 'Connect Exa' }).hasAttribute('disabled')).toBe(
        true,
      );
    });

    fireEvent.click(blendRadio);
    expect(posts().filter((call) => call.path === '/api/v1/web-search/routing')).toEqual([]);

    act(() => {
      resolveTregToggle?.();
    });
    await waitFor(() => {
      expect(tregSwitch.getAttribute('aria-checked')).toBe('true');
      expect(blendRadio.getAttribute('aria-disabled')).toBeNull();
    });

    fireEvent.click(blendRadio);
    await waitFor(() => expect(blendRadio.getAttribute('aria-checked')).toBe('true'));
    expect(tregSwitch.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/Connected · ending 9999/)).toBeTruthy();

    expect(
      posts()
        .filter((call) => call.path.startsWith('/api/v1/web-search/'))
        .map((call) => ({ path: call.path, body: call.body })),
    ).toEqual([
      {
        path: '/api/v1/web-search/key',
        body: { provider: 'tavily', key: 'tvly-delayed-key-9999' },
      },
      { path: '/api/v1/web-search/key', body: { provider: 'treg', enabled: true } },
      {
        path: '/api/v1/web-search/routing',
        body: { routing: { strategy: 'blend', order: ['tavily', 'exa'] } },
      },
    ]);
  });
});
