import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { WebSearchSection } from '@/settings/web-search/WebSearchSection';
import type { WebSearchSettings } from '@/web-search';
import { renderInRouter, snapshot, stubFetch, v1Only, workspaceValue } from '../workspace/harness';
import { exaSettings, searchSettings } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

function workspaceForAccount(context: string) {
  return workspaceValue(
    snapshot({
      attention: { context, chats: [], received: [], unread: [], items: [] },
    }),
  );
}

const excludedCases: readonly (readonly [string, WebSearchSettings])[] = [
  ['Exa', searchSettings({ routing: { strategy: 'priority', order: ['tavily'] } })],
  ['Tavily', searchSettings({ routing: { strategy: 'priority', order: ['exa'] } })],
];

test.each(excludedCases)(
  'connecting %s states that routing excludes it',
  async (label, settings) => {
    stubFetch(v1Only((path) => (path === '/api/v1/web-search' ? settings : {})));
    await renderInRouter(<WebSearchSection />, workspaceForAccount(`acct-excluded-${label}`));
    fireEvent.click(await screen.findByRole('button', { name: `Connect ${label}` }));
    expect(screen.getByRole('button', { name: 'Connect' })).toBeTruthy();
    const disclosure = screen.getByText(/Your search routing excludes/).textContent;
    expect(disclosure).toContain(`excludes ${label}, so bots will not send searches to it`);
    expect(disclosure).toContain(`${label} will receive the search query and bill your account`);
  },
);

test('workspace owner with household sharing is told members can use Tavily in status and form', async () => {
  const settings = searchSettings({
    connected: true,
    readable: true,
    last4: '1234',
    householdCanUse: true,
  });
  stubFetch(v1Only((path) => (path === '/api/v1/web-search' ? settings : {})));
  await renderInRouter(<WebSearchSection />, workspaceForAccount('acct-owner'));
  expect(
    await screen.findByText(
      /Key ending 1234\. Your household can use it until they add their own\./,
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/Only your requests use it/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Replace Tavily key' }));
  expect(
    await screen.findByText(
      /Your household can use it until they add their own, and you’ll only see its last four characters\./,
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/Only your requests use it/)).toBeNull();
});

test('non-owner household Tavily keeps shared wording and a personal key form', async () => {
  const settings = searchSettings({ usingHouseholdKey: true });
  stubFetch(v1Only((path) => (path === '/api/v1/web-search' ? settings : {})));
  await renderInRouter(<WebSearchSection />, workspaceForAccount('acct-member'));
  expect(
    await screen.findByText(/Searching on the household’s shared key until you add your own\./),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Connect Tavily' }));
  expect(
    await screen.findByText(
      /Only your requests use it, and you’ll only see its last four characters\./,
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/Your household can use it until they add their own/)).toBeNull();
});

test('connecting submits once, blocks routing changes while pending, and refreshes the current account settings', async () => {
  let resolveSave: (() => void) | null = null;
  let state = searchSettings();
  const { posts } = stubFetch(
    v1Only((path, body) => {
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
      return state;
    }),
  );

  const view = await renderInRouter(<WebSearchSection />, workspaceForAccount('acct-connect'));
  fireEvent.click(await screen.findByRole('button', { name: 'Connect Exa' }));
  fireEvent.change(screen.getByLabelText('Exa API key', { selector: 'input' }), {
    target: { value: 'exa-key-9012' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

  const connecting = await screen.findByRole('button', { name: 'Connecting…' });
  expect(connecting.hasAttribute('disabled')).toBe(true);
  expect(posts().filter((call) => call.path === '/api/v1/web-search/key')).toHaveLength(1);

  const form = screen.getByLabelText('Exa API key', { selector: 'input' }).closest('form');
  if (!form) throw new Error('Expected the search key form.');
  fireEvent.submit(form);
  const blend = screen.getByRole('radio', { name: /Blend results/ });
  expect(blend.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(blend);
  expect(posts().filter((call) => call.path === '/api/v1/web-search/key')).toHaveLength(1);
  expect(posts().filter((call) => call.path === '/api/v1/web-search/routing')).toEqual([]);

  act(() => resolveSave?.());
  await screen.findByText(/Key ending 9012\. Saved locally, checked on first use\./);
  expect(view.client.getQueryData(['web-search', 'acct-connect'])).toMatchObject({
    exa: { connected: true, last4: '9012' },
    availability: { exa: { status: 'available' } },
  });
  expect(view.client.getQueryData(['web-search'])).toBeUndefined();
  expect(posts().filter((call) => call.path === '/api/v1/web-search/key')).toHaveLength(1);
});
