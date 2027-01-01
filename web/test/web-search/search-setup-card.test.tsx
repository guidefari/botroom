import { fireEvent, screen, waitFor } from '@testing-library/react';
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
    await screen.findByText(/Your account has no search provider yet\. Tavily is the default:/),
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
  'Automatic with %s is set up and never asks for Tavily',
  async (name, settings) => {
    const view = await renderCard(settings, { id: `ready-${name}` });
    expect(await screen.findByText(READY)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add key' })).toBeNull();
    view.unmount();
  },
);

test('a chosen Exa route excludes Tavily, opens settings and only promises when setup can resume', async () => {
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
    await screen.findByText(
      'Exa is selected for web searches, but it isn’t set up. Add your Exa key or change your search routing in Web search settings.',
    ),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Add key' })).toBeNull();
  expect(screen.getByText(/After you add the key, Botroom resumes this request once/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Web search settings' }));
  await waitFor(() => expect(view.router.state.location.href).toContain('?settings=web-search'));
  view.unmount();

  const noStorage = await renderCard(
    searchSettings({ storage: false, routing: { strategy: 'priority', order: ['exa'] } }),
    { id: 'exa-no-storage', resumable: true },
  );
  expect(await screen.findByText(/Exa is selected for web searches/)).toBeTruthy();
  expect(screen.queryByText(/After you add the key, Botroom resumes/)).toBeNull();
  noStorage.unmount();
});

test('a chosen missing Tavily route keeps the in-chat form and ignores an excluded Exa key', async () => {
  await renderCard(
    searchSettings({
      routing: { strategy: 'priority', order: ['tavily'] },
      exa: exaSettings({ connected: true, readable: true, last4: '9012' }),
    }),
    { id: 'tavily-route', resumable: true },
  );
  expect(
    await screen.findByText(/Tavily is selected for web searches, but it isn’t set up\./),
  ).toBeTruthy();
  expect(screen.queryByText(/no search provider yet/)).toBeNull();
  expect(screen.getByText(/After you add the key, Botroom resumes this request once/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Add key' }));
  expect(screen.getByLabelText('Tavily API key')).toBeTruthy();
});

test('host Exa is Automatic only and an explicit route reports it unavailable', async () => {
  await renderCard(
    searchSettings({
      routing: { strategy: 'priority', order: ['exa'] },
      exa: exaSettings({ hostConfigured: true }),
    }),
    { id: 'host-exa-explicit' },
  );
  expect(
    await screen.findByText(
      'Exa is selected for web searches, but host-configured Exa only applies to Automatic. Add your own Exa key or change your search routing in Web search settings.',
    ),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Add key' })).toBeNull();
});

test('an unreadable personal Exa key is not hidden by host Exa in an explicit route', async () => {
  await renderCard(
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
  expect(screen.getByRole('button', { name: 'Replace Exa key' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Add key' })).toBeNull();
  expect(screen.queryByText(/After you add the key, Botroom resumes/)).toBeNull();
});

test('an unreadable household Tavily key tells the member to ask the owner', async () => {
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
  expect(screen.queryByText(/After you add the key, Botroom resumes/)).toBeNull();
});
