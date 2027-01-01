import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SearchRoutingSection } from '@/settings/web-search/SearchRoutingSection';
import { exaSettings, searchSettings } from './fixtures';
import {
  normalizeProviderOrder,
  providerReadinessFromSettings,
  routingModeOf,
  type SearchProviderId,
  type SearchProviderReadinessMap,
  type SearchRoutingPreference,
  type SearchRoutingValue,
} from '@/settings/web-search/search-routing-model';

const BOTH_ACCOUNT_CONFIGURED: SearchProviderReadinessMap = {
  tavily: {
    label: 'Tavily',
    readiness: { state: 'ready', source: 'personal', last4: '1234' },
  },
  exa: {
    label: 'Exa',
    readiness: { state: 'saved_unverified', last4: '5678' },
  },
};

function ControlledHarness({
  initial,
  providers = BOTH_ACCOUNT_CONFIGURED,
  onEmit,
}: {
  readonly initial: SearchRoutingValue | null;
  readonly providers?: SearchProviderReadinessMap;
  readonly onEmit: (next: SearchRoutingPreference | null) => void;
}) {
  const [value, setValue] = useState<SearchRoutingValue | null>(initial);
  return (
    <SearchRoutingSection
      value={value}
      providers={providers}
      onChange={(next) => {
        onEmit(next);
        setValue(next);
      }}
    />
  );
}

describe('SearchRoutingSection', () => {
  it('shows who supplies Exa when the shared Tavily key cannot be read', () => {
    const providers = (hostConfigured: boolean) =>
      providerReadinessFromSettings(
        searchSettings({
          usingHouseholdKey: true,
          availability: { tavily: { status: 'unreadable' }, exa: { status: 'available' } },
          exa: exaSettings({ connected: true, readable: true, hostConfigured }),
        }),
      );
    const view = render(
      <ControlledHarness initial={null} providers={providers(false)} onEmit={() => {}} />,
    );
    expect(screen.getByText('Automatic uses your Exa key.')).toBeTruthy();
    view.rerender(
      <ControlledHarness initial={null} providers={providers(true)} onEmit={() => {}} />,
    );
    expect(screen.getByText('Automatic uses the server’s Exa account.')).toBeTruthy();
  });

  it('switches between automatic, single provider, priority fallback, and parallel blend with clear disclosures', () => {
    const emitted: (SearchRoutingPreference | null)[] = [];
    const { container } = render(
      <ControlledHarness initial={null} onEmit={(next) => emitted.push(next)} />,
    );

    const autoRadio = screen.getByRole('radio', { name: /Automatic \(default\)/ });
    const singleRadio = screen.getByRole('radio', { name: /One provider only/ });
    const priorityRadio = screen.getByRole('radio', { name: /Priority order/ });
    const blendRadio = screen.getByRole('radio', { name: /Blend results/ });

    expect(autoRadio.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('Automatic tries Tavily first, then Exa if needed.')).toBeTruthy();
    expect(screen.getByText(/Exa uses a locally saved key/)).toBeTruthy();
    expect(container.textContent).not.toMatch(/[$€£]\s*\d/);

    fireEvent.click(autoRadio);
    expect(emitted).toEqual([]);

    fireEvent.click(singleRadio);
    expect(emitted).toEqual([{ strategy: 'priority', order: ['tavily'] }]);
    expect(singleRadio.getAttribute('aria-checked')).toBe('true');
    const singleGroup = screen.getByRole('radiogroup', { name: 'Only search with' });
    expect(
      within(singleGroup)
        .getByRole('radio', { name: /Tavily/ })
        .getAttribute('aria-checked'),
    ).toBe('true');
    expect(
      screen.getByText(/Single provider: sends each query only to Tavily, with no fallback to Exa/),
    ).toBeTruthy();

    fireEvent.click(within(singleGroup).getByRole('radio', { name: /Exa/ }));
    expect(emitted.at(-1)).toEqual({ strategy: 'priority', order: ['exa'] });
    expect(
      screen.getByText(/Single provider: sends each query only to Exa, with no fallback to Tavily/),
    ).toBeTruthy();
    expect(screen.getByText('Saved, unverified')).toBeTruthy();
    expect(screen.getByText('Key ending 5678. Saved locally, checked on first use.')).toBeTruthy();

    fireEvent.click(priorityRadio);
    expect(emitted.at(-1)).toEqual({ strategy: 'priority', order: ['exa', 'tavily'] });
    expect(screen.getByText('Ready. Key ending 1234.')).toBeTruthy();
    expect(screen.getByText('Saved, unverified')).toBeTruthy();
    expect(
      screen.getByText(
        /Sequential fallback: sends each query to Exa first, and falls back to Tavily only if Exa is unavailable/,
      ),
    ).toBeTruthy();

    fireEvent.click(blendRadio);
    expect(emitted.at(-1)).toEqual({ strategy: 'blend', order: ['exa', 'tavily'] });
    expect(blendRadio.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('1st in blend')).toBeTruthy();
    expect(screen.getByText('2nd in blend')).toBeTruthy();
    expect(
      screen.getByText(
        /Parallel search: sends each query to every ready account provider at the same time and merges results with Exa prioritized before Tavily\..*uses quota on each provider queried/,
      ),
    ).toBeTruthy();

    fireEvent.click(autoRadio);
    expect(emitted.at(-1)).toBeNull();
    expect(autoRadio.getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).not.toMatch(/[$€£]\s*\d/);
  });

  it('reorders providers with explicit up and down controls, preserves keyboard focus, and announces confirmed moves', () => {
    const initialOrder: readonly SearchProviderId[] = ['tavily', 'exa'];
    const emitted: (SearchRoutingPreference | null)[] = [];
    render(
      <ControlledHarness
        initial={{ strategy: 'priority', order: initialOrder }}
        onEmit={(next) => emitted.push(next)}
      />,
    );

    const list = screen.getByRole('list', { name: 'Search provider order' });
    const itemsBefore = within(list).getAllByRole('listitem');
    expect(itemsBefore).toHaveLength(2);
    expect(itemsBefore[0]?.textContent).toContain('Tavily');
    expect(itemsBefore[0]?.textContent).toContain('Primary');
    expect(itemsBefore[1]?.textContent).toContain('Exa');
    expect(itemsBefore[1]?.textContent).toContain('Fallback');

    const tavilyUp = screen.getByRole('button', { name: 'Move Tavily up' });
    const tavilyDown = screen.getByRole('button', { name: 'Move Tavily down' });
    const exaUp = screen.getByRole('button', { name: 'Move Exa up' });
    const exaDown = screen.getByRole('button', { name: 'Move Exa down' });

    expect(tavilyUp.hasAttribute('disabled')).toBe(true);
    expect(tavilyDown.hasAttribute('disabled')).toBe(false);
    expect(exaUp.hasAttribute('disabled')).toBe(false);
    expect(exaDown.hasAttribute('disabled')).toBe(true);

    exaUp.focus();
    fireEvent.click(exaUp);

    expect(emitted).toEqual([{ strategy: 'priority', order: ['exa', 'tavily'] }]);
    expect(initialOrder).toEqual(['tavily', 'exa']);

    const itemsAfter = within(list).getAllByRole('listitem');
    expect(itemsAfter[0]?.textContent).toContain('Exa');
    expect(itemsAfter[0]?.textContent).toContain('Primary');
    expect(itemsAfter[1]?.textContent).toContain('Tavily');
    expect(itemsAfter[1]?.textContent).toContain('Fallback');
    expect(screen.getByRole('status').textContent).toBe('Moved Exa to position 1 of 2.');

    const exaDownAfter = screen.getByRole('button', { name: 'Move Exa down' });
    expect(document.activeElement).toBe(exaDownAfter);

    fireEvent.click(exaDownAfter);
    expect(emitted).toEqual([
      { strategy: 'priority', order: ['exa', 'tavily'] },
      { strategy: 'priority', order: ['tavily', 'exa'] },
    ]);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move Exa up' }));
    expect(screen.getByRole('status').textContent).toBe('Moved Exa to position 2 of 2.');
  });

  it('defers announcement and focus transfer until an async parent update and busy state settle', () => {
    const emitted: (SearchRoutingPreference | null)[] = [];
    const { rerender } = render(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['tavily', 'exa'] }}
        providers={BOTH_ACCOUNT_CONFIGURED}
        onChange={(next) => emitted.push(next)}
      />,
    );

    const exaUp = screen.getByRole('button', { name: 'Move Exa up' });
    exaUp.focus();
    fireEvent.click(exaUp);

    expect(emitted).toEqual([{ strategy: 'priority', order: ['exa', 'tavily'] }]);
    expect(screen.getByRole('status').textContent).toBe('');

    rerender(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['exa', 'tavily'] }}
        providers={BOTH_ACCOUNT_CONFIGURED}
        busy
        onChange={(next) => emitted.push(next)}
      />,
    );

    const liveStatuses = screen.getAllByRole('status');
    expect(liveStatuses.some((node) => node.textContent === 'Moved Exa to position 1 of 2.')).toBe(
      false,
    );
    expect(screen.getByRole('button', { name: 'Move Exa down' }).hasAttribute('disabled')).toBe(
      true,
    );

    rerender(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['exa', 'tavily'] }}
        providers={BOTH_ACCOUNT_CONFIGURED}
        busy={false}
        onChange={(next) => emitted.push(next)}
      />,
    );

    expect(screen.getByRole('status').textContent).toBe('Moved Exa to position 1 of 2.');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move Exa down' }));
  });

  it('suppresses false announcements and restores originating focus when an async move fails', () => {
    const emitted: (SearchRoutingPreference | null)[] = [];
    const { rerender } = render(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['exa', 'tavily'] }}
        providers={BOTH_ACCOUNT_CONFIGURED}
        onChange={(next) => emitted.push(next)}
      />,
    );

    const tavilyUp = screen.getByRole('button', { name: 'Move Tavily up' });
    tavilyUp.focus();
    fireEvent.click(tavilyUp);

    rerender(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['exa', 'tavily'] }}
        providers={BOTH_ACCOUNT_CONFIGURED}
        busy
        onChange={(next) => emitted.push(next)}
      />,
    );

    rerender(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['exa', 'tavily'] }}
        providers={BOTH_ACCOUNT_CONFIGURED}
        busy={false}
        error="Could not save order."
        onChange={(next) => emitted.push(next)}
      />,
    );

    expect(screen.getByRole('alert').textContent).toBe('Could not save order.');
    expect(screen.getByRole('status').textContent).toBe('');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move Tavily up' }));
    expect(emitted).toEqual([{ strategy: 'priority', order: ['tavily', 'exa'] }]);
  });

  it('never widens single-provider, duplicate, empty, or invalid orders', () => {
    const singleOrder: readonly SearchProviderId[] = ['exa'];
    expect(normalizeProviderOrder(singleOrder)).toEqual(['exa']);
    expect(normalizeProviderOrder(['exa', 'exa'])).toEqual(['exa']);
    expect(normalizeProviderOrder(['tavily'])).toEqual(['tavily']);
    expect(normalizeProviderOrder([])).toEqual([]);
    expect(routingModeOf({ strategy: 'priority', order: [] })).toBeNull();
    expect(singleOrder).toEqual(['exa']);

    const emitted: (SearchRoutingPreference | null)[] = [];
    const { rerender } = render(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: singleOrder }}
        providers={BOTH_ACCOUNT_CONFIGURED}
        onChange={(next) => emitted.push(next)}
      />,
    );

    expect(
      screen.getByRole('radio', { name: /One provider only/ }).getAttribute('aria-checked'),
    ).toBe('true');
    expect(screen.queryByRole('list', { name: 'Search provider order' })).toBeNull();
    const singleGroup = screen.getByRole('radiogroup', { name: 'Only search with' });
    expect(
      within(singleGroup).getByRole('radio', { name: /Exa/ }).getAttribute('aria-checked'),
    ).toBe('true');

    fireEvent.click(within(singleGroup).getByRole('radio', { name: /Tavily/ }));
    expect(emitted).toEqual([{ strategy: 'priority', order: ['tavily'] }]);

    rerender(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: [] }}
        providers={BOTH_ACCOUNT_CONFIGURED}
        onChange={(next) => emitted.push(next)}
      />,
    );
    expect(screen.queryByRole('list', { name: 'Search provider order' })).toBeNull();
    expect(screen.getByText(/No valid search provider is selected/)).toBeTruthy();
    for (const radio of screen.getAllByRole('radio')) {
      expect(radio.getAttribute('aria-checked')).toBe('false');
    }
  });

  it('treats host-only Exa as Automatic-only and never ready for explicit account routes, and redacts malformed last4', () => {
    const providers: SearchProviderReadinessMap = {
      tavily: {
        label: 'Tavily',
        readiness: {
          state: 'ready',
          source: 'personal',
          last4: 'tvly-full-secret-token-should-never-render',
        },
      },
      exa: {
        label: 'Exa',
        readiness: { state: 'host_only' },
      },
    };
    const { container, rerender } = render(
      <SearchRoutingSection
        value={{ strategy: 'blend', order: ['tavily', 'exa'] }}
        providers={providers}
        onChange={() => {}}
      />,
    );

    expect(container.textContent).not.toContain('tvly-full-secret-token-should-never-render');
    expect(screen.getByText('Ready to search with your saved key.')).toBeTruthy();
    expect(screen.getByText('Automatic only')).toBeTruthy();
    expect(
      screen.getByText(
        'Host-configured for Automatic mode only. Add your own key to use this provider in explicit account routes.',
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        'Only Tavily has a usable account key right now, so queries are sent only to Tavily until another provider has an account key.',
      ),
    ).toBeTruthy();

    rerender(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['exa'] }}
        providers={providers}
        onChange={() => {}}
      />,
    );
    expect(
      screen.getByText(
        /Exa is only host-configured for Automatic mode and has no personal account key/,
      ),
    ).toBeTruthy();

    rerender(<SearchRoutingSection value={null} providers={providers} onChange={() => {}} />);
    expect(
      screen.getByText(
        'Host-configured Exa is set on this server and applies to Automatic mode only.',
      ),
    ).toBeTruthy();
  });

  it('locks controls during busy and unavailable states and supports keyboard strategy navigation', () => {
    const emitted: (SearchRoutingPreference | null)[] = [];
    const { container, rerender } = render(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['tavily', 'exa'] }}
        providers={BOTH_ACCOUNT_CONFIGURED}
        busy
        onChange={(next) => emitted.push(next)}
      />,
    );

    expect(container.querySelector('[aria-busy="true"]')).toBeTruthy();
    expect(screen.getByText('Saving search routing…')).toBeTruthy();
    const blendWhileBusy = screen.getByRole('radio', { name: /Blend results/ });
    const exaUpWhileBusy = screen.getByRole('button', { name: 'Move Exa up' });
    expect(blendWhileBusy.getAttribute('aria-disabled')).toBe('true');
    expect(exaUpWhileBusy.hasAttribute('disabled')).toBe(true);
    fireEvent.click(blendWhileBusy);
    fireEvent.click(exaUpWhileBusy);
    expect(emitted).toEqual([]);

    rerender(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['tavily', 'exa'] }}
        providers={BOTH_ACCOUNT_CONFIGURED}
        onChange={(next) => emitted.push(next)}
      />,
    );

    const priorityRadio = screen.getByRole('radio', { name: /Priority order/ });
    priorityRadio.focus();
    fireEvent.keyDown(priorityRadio, { key: 'ArrowDown' });
    expect(emitted).toEqual([{ strategy: 'blend', order: ['tavily', 'exa'] }]);

    rerender(
      <SearchRoutingSection
        value={{ strategy: 'blend', order: ['exa', 'tavily'] }}
        providers={BOTH_ACCOUNT_CONFIGURED}
        unavailable
        unavailableReason="Encrypted storage is locked on this host."
        error="Could not save the previous change."
        onChange={(next) => emitted.push(next)}
      />,
    );

    expect(screen.getByText('Routing changes unavailable')).toBeTruthy();
    expect(screen.getByText('Encrypted storage is locked on this host.')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('Could not save the previous change.');

    const blendRadio = screen.getByRole('radio', { name: /Blend results/ });
    const tavilyUp = screen.getByRole('button', { name: 'Move Tavily up' });
    expect(blendRadio.getAttribute('aria-disabled')).toBe('true');
    expect(tavilyUp.hasAttribute('disabled')).toBe(true);
    fireEvent.keyDown(blendRadio, { key: 'ArrowUp' });
    fireEvent.click(tavilyUp);
    expect(emitted).toHaveLength(1);
  });
});
