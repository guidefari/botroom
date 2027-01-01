import { expect, test, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { ToolsSection } from '@/settings/ToolsSection';
import { renderWorkspace, snapshot, stubFetch, v1, workspaceValue } from '../workspace/harness';
import { exaSettings, searchSettings } from '../web-search/fixtures';

afterEach(() => vi.unstubAllGlobals());

test('Tools shows a readable Exa-only account as set up instead of asking for a key', async () => {
  const payload = searchSettings({
    exa: exaSettings({ connected: true, readable: true, last4: '9012' }),
  });
  stubFetch(v1((path) => (path === '/api/v1/web-search' ? payload : {})));
  renderWorkspace(<ToolsSection go={() => {}} />, workspaceValue(snapshot()));
  expect(await screen.findByText('Exa key ending 9012')).toBeTruthy();
  expect(screen.queryByText('Add a key so bots can search the web.')).toBeNull();
});
