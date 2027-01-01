import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { WebSearchSettings } from '@/web-search';
import { SearchSetupCard } from '@/web-search';
import {
  renderInRouter,
  snapshot,
  stubFetch,
  v1,
  v1Error,
  workspaceValue,
} from '../workspace/harness';
import { exaSettings, searchSettings } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

const READY =
  'Web search is set up. This request does not resume automatically. Ask again to search.';

async function renderCard(
  settings: WebSearchSettings,
  { id = 'card', resumable = false }: { id?: string; resumable?: boolean } = {},
) {
  stubFetch(v1((path) => (path === '/api/v1/web-search' ? settings : {})));
  return renderInRouter(
    <SearchSetupCard id={id} resumable={resumable} />,
    workspaceValue(snapshot()),
  );
}

test('the web search setup card can be put away for one request without hiding the next', async () => {
  stubFetch(() => v1Error('Busy', 503, 'unavailable'));
  const card = (id: string) => <SearchSetupCard key={id} id={id} />;
  const first = await renderInRouter(card('request-1'), workspaceValue(snapshot()));
  fireEvent.click(await screen.findByRole('button', { name: 'Not now' }));
  expect(screen.queryByRole('region', { name: 'Web search setup' })).toBeNull();
  first.unmount();
  const second = await renderInRouter(
    <>
      {card('request-1')}
      {card('request-2')}
    </>,
    workspaceValue(snapshot()),
  );
  expect(await screen.findAllByRole('button', { name: 'Not now' })).toHaveLength(1);
  second.unmount();
});

test('the error state retries loading setup without losing the card', async () => {
  let failed = true;
  const { calls } = stubFetch(
    v1((path) =>
      path === '/api/v1/web-search' ? (failed ? v1Error('Busy') : searchSettings()) : {},
    ),
  );
  await renderInRouter(<SearchSetupCard id="retry-request" />, workspaceValue(snapshot()));
  expect(await screen.findByText('Couldn’t load web search setup.')).toBeTruthy();
  failed = false;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(
    await screen.findByText(
      /Your account has no search provider yet\. Choose a provider to connect:/,
    ),
  ).toBeTruthy();
  expect(calls.filter((call) => call.path === '/api/v1/web-search')).toHaveLength(2);
});

const readyCases: readonly (readonly [string, WebSearchSettings])[] = [
  [
    'readable Exa without availability',
    searchSettings({ exa: exaSettings({ connected: true, readable: true, last4: '9012' }) }),
  ],
  [
    'server availability',
    searchSettings({
      exa: exaSettings({ connected: true, readable: true, last4: '9012' }),
      availability: { tavily: { status: 'missing' }, exa: { status: 'available' } },
    }),
  ],
  ['household Tavily', searchSettings({ usingHouseholdKey: true })],
  ['host Exa', searchSettings({ exa: exaSettings({ hostConfigured: true }) })],
];

test.each(readyCases)(
  'Automatic with %s is set up and never asks for a provider',
  async (name, settings) => {
    const view = await renderCard(settings, { id: `ready-${name}` });
    expect(await screen.findByText(READY)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Connect (Exa|Tavily)$/ })).toBeNull();
    view.unmount();
  },
);

test('Automatic offers both provider choices and reveals form, steps and disclosure only after a choice', async () => {
  const view = await renderCard(searchSettings(), { id: 'automatic-choices', resumable: true });
  const connectExa = await screen.findByRole('button', { name: 'Connect Exa' });
  expect(screen.getByRole('button', { name: 'Connect Tavily' })).toBeTruthy();
  expect(screen.queryByText(/When your bots use/)).toBeNull();
  expect(screen.queryByRole('link', { name: 'Open' })).toBeNull();
  expect(screen.queryByLabelText(/API key/)).toBeNull();

  fireEvent.click(connectExa);
  const exaInput = await screen.findByLabelText('Exa API key');
  expect(document.activeElement).toBe(exaInput);
  expect(screen.getByText(/After you add the key, Botroom resumes this request once/)).toBeTruthy();
  expect(
    screen.getByText(
      'When your bots use Exa, Exa receives the search query and bills your account according to your plan.',
    ),
  ).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Open' })).toBeTruthy();
  expect(
    screen.getByText(
      /Saved locally, checked on first use\. Botroom stores it encrypted without calling Exa yet\./,
    ),
  ).toBeTruthy();
  expect(
    screen.getByText(/Only your requests use it, and you’ll only see its last four characters\./),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Connect Tavily' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(await screen.findByRole('button', { name: 'Connect Exa' })).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Connect Exa' }));
  expect(screen.queryByLabelText('Exa API key')).toBeNull();
  expect(screen.queryByText(/When your bots use/)).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Connect Tavily' }));
  const tavilyInput = screen.getByLabelText('Tavily API key');
  fireEvent.keyDown(tavilyInput, { key: 'Escape' });
  expect(await screen.findByRole('button', { name: 'Connect Tavily' })).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Connect Tavily' }));
  expect(screen.queryByLabelText('Tavily API key')).toBeNull();
  view.unmount();
});

test('a chosen Exa route only offers Connect Exa and resumes only when its key can be saved', async () => {
  const view = await renderCard(
    searchSettings({
      connected: true,
      readable: true,
      last4: '1234',
      routing: { strategy: 'priority', order: ['exa'] },
    }),
    { id: 'exa-route', resumable: true },
  );
  expect(
    await screen.findByText('Exa is selected for web searches, but it isn’t set up.'),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Connect Exa' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Connect Tavily' })).toBeNull();
  expect(screen.queryByText(/After you add the key, Botroom resumes/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Web search settings' }));
  await waitFor(() => expect(view.router.state.location.href).toContain('?settings=web-search'));

  fireEvent.click(screen.getByRole('button', { name: 'Connect Exa' }));
  expect(await screen.findByLabelText('Exa API key')).toBeTruthy();
  expect(screen.getByText(/After you add the key, Botroom resumes this request once/)).toBeTruthy();
  view.unmount();

  const noStorage = await renderCard(
    searchSettings({ storage: false, routing: { strategy: 'priority', order: ['exa'] } }),
    { id: 'exa-no-storage', resumable: true },
  );
  expect(await screen.findByText(/Exa is selected for web searches/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Connect Exa' }).hasAttribute('disabled')).toBe(true);
  expect(screen.queryByText(/After you add the key, Botroom resumes/)).toBeNull();
  noStorage.unmount();
});

test('a chosen missing Tavily route only offers Connect Tavily and ignores an excluded Exa key', async () => {
  await renderCard(
    searchSettings({
      routing: { strategy: 'priority', order: ['tavily'] },
      householdCanUse: true,
      exa: exaSettings({ connected: true, readable: true, last4: '9012' }),
    }),
    { id: 'tavily-route', resumable: true },
  );
  expect(
    await screen.findByText(/Tavily is selected for web searches, but it isn’t set up\./),
  ).toBeTruthy();
  expect(screen.queryByText(/no search provider yet/)).toBeNull();
  expect(screen.getByRole('button', { name: 'Connect Tavily' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Connect Exa' })).toBeNull();
  expect(screen.queryByText(/After you add the key, Botroom resumes/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Connect Tavily' }));
  expect(await screen.findByLabelText('Tavily API key')).toBeTruthy();
  expect(
    screen.getByText(
      'When your bots use Tavily, Tavily receives the search query and bills your account according to your plan.',
    ),
  ).toBeTruthy();
  expect(
    screen.getByText(
      /Your household can use it until they add their own, and you’ll only see its last four characters\./,
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/Only your requests use it/)).toBeNull();
  expect(screen.getByText(/After you add the key, Botroom resumes this request once/)).toBeTruthy();
});

test('host Exa is Automatic only and an explicit route offers Connect Exa without widening to Tavily', async () => {
  await renderCard(
    searchSettings({
      routing: { strategy: 'priority', order: ['exa'] },
      exa: exaSettings({ hostConfigured: true }),
    }),
    { id: 'host-exa-explicit' },
  );
  expect(
    await screen.findByText(
      'Exa is selected for web searches, but host-configured Exa only applies to Automatic. Connect your own Exa key or change your search routing in Web search settings.',
    ),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Connect Exa' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Connect Tavily' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Connect Exa' }));
  expect(await screen.findByLabelText('Exa API key')).toBeTruthy();
});

test('an unreadable personal Exa key is not hidden by host Exa and replaces via Settings', async () => {
  const view = await renderCard(
    searchSettings({
      routing: { strategy: 'priority', order: ['exa'] },
      availability: { tavily: { status: 'missing' }, exa: { status: 'available' } },
      exa: exaSettings({ connected: true, readable: false, hostConfigured: true, last4: '9012' }),
    }),
    { id: 'unreadable-exa-host', resumable: true },
  );
  expect(await screen.findByRole('region', { name: 'Web search key can’t be read' })).toBeTruthy();
  expect(
    screen.getByText(
      'Your saved Exa key can’t be read. Replace it in Web search settings to search again.',
    ),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Connect / })).toBeNull();
  expect(screen.queryByText(/After you add the key, Botroom resumes/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Replace Exa key' }));
  await waitFor(() => expect(view.router.state.location.href).toContain('?settings=web-search'));
});

test('an unreadable household Tavily key asks for the owner and offers another allowed provider', async () => {
  await renderCard(
    searchSettings({
      usingHouseholdKey: true,
      availability: { tavily: { status: 'unreadable' }, exa: { status: 'missing' } },
    }),
    { id: 'unreadable-household', resumable: true },
  );
  expect(await screen.findByRole('region', { name: 'Web search key can’t be read' })).toBeTruthy();
  expect(
    screen.getByText(
      'The household’s Tavily key can’t be read. Ask the household owner to replace it in Web search settings.',
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/Your saved Tavily key/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Replace Tavily key' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Web search settings' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Connect Exa' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Connect Tavily' })).toBeNull();
  expect(screen.queryByText(/After you add the key, Botroom resumes/)).toBeNull();
});

test('connecting from chat submits once and updates account scoped settings', async () => {
  let resolveSave: (() => void) | null = null;
  let state = searchSettings();
  const { posts } = stubFetch(
    v1((path, body) => {
      if (path === '/api/v1/web-search/key' && body && typeof body === 'object') {
        return new Promise((resolve) => {
          resolveSave = () => {
            state = searchSettings({
              exa: exaSettings({ connected: true, readable: true, last4: '9012' }),
              availability: { tavily: { status: 'missing' }, exa: { status: 'available' } },
            });
            resolve(state);
          };
        });
      }
      return path === '/api/v1/web-search' ? state : {};
    }),
  );
  const view = await renderInRouter(
    <SearchSetupCard id="chat-connect" />,
    workspaceValue(snapshot()),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Connect Exa' }));
  const input = screen.getByLabelText('Exa API key', { selector: 'input' });
  fireEvent.change(input, {
    target: { value: 'exa-key-9012' },
  });
  const connect = screen.getByRole('button', { name: 'Connect' });
  fireEvent.click(connect);
  fireEvent.click(connect);
  const connecting = await screen.findByRole('button', { name: 'Connecting…' });
  expect(connecting.hasAttribute('disabled')).toBe(true);
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(document.contains(input)).toBe(true);
  const form = input.closest('form');
  if (!form) throw new Error('Expected the search key form.');
  fireEvent.submit(form);
  expect(posts().filter((call) => call.path === '/api/v1/web-search/key')).toHaveLength(1);

  act(() => resolveSave?.());
  await screen.findByText(READY);
  expect(view.client.getQueryData(['web-search', 'session-a'])).toMatchObject({
    exa: { connected: true, last4: '9012' },
    availability: { exa: { status: 'available' } },
  });
  expect(view.client.getQueryData(['web-search'])).toBeUndefined();
  expect(posts().filter((call) => call.path === '/api/v1/web-search/key')).toHaveLength(1);
});
