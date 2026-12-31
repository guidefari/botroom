import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SearchRoutingSection } from '@/settings/web-search/SearchRoutingSection';
import type {
  SearchProviderId,
  SearchProviderReadinessMap,
  SearchRoutingValue,
} from '@/settings/web-search/search-routing-model';

const BOTH_READY: SearchProviderReadinessMap = {
  tavily: {
    label: 'Tavily',
    readiness: { state: 'ready', source: 'personal', last4: '1234' },
  },
  exa: {
    label: 'Exa',
    readiness: { state: 'ready', source: 'environment' },
  },
};

function ControlledHarness({
  initial,
  onEmit,
}: {
  readonly initial: SearchRoutingValue;
  readonly onEmit: (next: SearchRoutingValue) => void;
}) {
  const [value, setValue] = useState<SearchRoutingValue>(initial);
  return (
    <SearchRoutingSection
      value={value}
      providers={BOTH_READY}
      onChange={(next) => {
        onEmit(next);
        setValue(next);
      }}
    />
  );
}

describe('SearchRoutingSection', () => {
  it('switches between priority fallback and parallel blend with non-duplicated disclosures and no guessed prices', () => {
    const emitted: SearchRoutingValue[] = [];
    const { container } = render(
      <ControlledHarness
        initial={{ strategy: 'priority', order: ['tavily', 'exa'] }}
        onEmit={(next) => emitted.push(next)}
      />,
    );

    const priorityRadio = screen.getByRole('radio', { name: /Priority order/ });
    const blendRadio = screen.getByRole('radio', { name: /Blend results/ });

    expect(priorityRadio.getAttribute('aria-checked')).toBe('true');
    expect(blendRadio.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText('Ready. Key ending 1234.')).toBeTruthy();
    expect(screen.getByText('Ready via host configuration.')).toBeTruthy();
    expect(
      screen.getByText(
        /Sequential fallback: sends each query to Tavily first, and falls back to Exa only if Tavily is unavailable, errors, hits a provider rate limit, or returns no results\. Botroom spending limits stop search instead of falling back\./,
      ),
    ).toBeTruthy();
    expect(container.textContent).not.toMatch(/[$€£]\s*\d/);

    fireEvent.click(priorityRadio);
    expect(emitted).toEqual([]);

    fireEvent.click(blendRadio);
    expect(emitted).toEqual([{ strategy: 'blend', order: ['tavily', 'exa'] }]);
    expect(blendRadio.getAttribute('aria-checked')).toBe('true');
    expect(priorityRadio.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText('1st in blend')).toBeTruthy();
    expect(screen.getByText('2nd in blend')).toBeTruthy();
    expect(
      screen.getByText(
        /Parallel search: sends each query to every ready provider at the same time and merges results with Tavily prioritized before Exa\..*uses quota on each provider queried/,
      ),
    ).toBeTruthy();
    expect(container.textContent).not.toMatch(/[$€£]\s*\d/);
  });

  it('reorders providers with explicit up and down controls, preserves keyboard focus, and announces confirmed moves', () => {
    const initialOrder: readonly SearchProviderId[] = ['tavily', 'exa'];
    const emitted: SearchRoutingValue[] = [];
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
    expect(
      screen.getByText(
        /Sequential fallback: sends each query to Exa first, and falls back to Tavily/,
      ),
    ).toBeTruthy();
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
    const emitted: SearchRoutingValue[] = [];
    const { rerender } = render(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['tavily', 'exa'] }}
        providers={BOTH_READY}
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
        providers={BOTH_READY}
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
        providers={BOTH_READY}
        busy={false}
        onChange={(next) => emitted.push(next)}
      />,
    );

    expect(screen.getByRole('status').textContent).toBe('Moved Exa to position 1 of 2.');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move Exa down' }));

    const tavilyUp = screen.getByRole('button', { name: 'Move Tavily up' });
    tavilyUp.focus();
    fireEvent.click(tavilyUp);
    expect(screen.getByRole('status').textContent).toBe('Moved Exa to position 1 of 2.');

    rerender(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['tavily', 'exa'] }}
        providers={BOTH_READY}
        onChange={(next) => emitted.push(next)}
      />,
    );

    expect(screen.getByRole('status').textContent).toBe('Moved Tavily to position 1 of 2.');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move Tavily down' }));
  });

  it('suppresses false announcements and restores originating focus when an async move fails or is ignored', () => {
    const emitted: SearchRoutingValue[] = [];
    const { rerender } = render(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['tavily', 'exa'] }}
        providers={BOTH_READY}
        onChange={(next) => emitted.push(next)}
      />,
    );

    const exaUp = screen.getByRole('button', { name: 'Move Exa up' });
    exaUp.focus();
    fireEvent.click(exaUp);

    expect(emitted).toHaveLength(1);
    expect(screen.getByRole('status').textContent).toBe('');
    expect(document.activeElement).toBe(exaUp);

    const priorityRadio = screen.getByRole('radio', { name: /Priority order/ });
    priorityRadio.focus();

    rerender(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['exa', 'tavily'] }}
        providers={BOTH_READY}
        onChange={(next) => emitted.push(next)}
      />,
    );

    expect(screen.getByRole('status').textContent).toBe('');
    expect(document.activeElement).toBe(priorityRadio);

    const tavilyUp = screen.getByRole('button', { name: 'Move Tavily up' });
    tavilyUp.focus();
    fireEvent.click(tavilyUp);

    rerender(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['exa', 'tavily'] }}
        providers={BOTH_READY}
        busy
        onChange={(next) => emitted.push(next)}
      />,
    );

    rerender(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['exa', 'tavily'] }}
        providers={BOTH_READY}
        busy={false}
        error="Could not save order."
        onChange={(next) => emitted.push(next)}
      />,
    );

    expect(screen.getByRole('alert').textContent).toBe('Could not save order.');
    expect(screen.getByRole('status').textContent).toBe('');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move Tavily up' }));

    priorityRadio.focus();

    rerender(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['tavily', 'exa'] }}
        providers={BOTH_READY}
        busy={false}
        onChange={(next) => emitted.push(next)}
      />,
    );

    expect(screen.getByRole('status').textContent).toBe('');
    expect(document.activeElement).toBe(priorityRadio);
  });

  it('normalizes partial or duplicate provider orders at the component boundary without mutating caller input', () => {
    const partialOrder: readonly SearchProviderId[] = ['exa'];
    const emitted: SearchRoutingValue[] = [];
    const { rerender } = render(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: partialOrder }}
        providers={BOTH_READY}
        onChange={(next) => emitted.push(next)}
      />,
    );

    const list = screen.getByRole('list', { name: 'Search provider order' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain('Exa');
    expect(items[1]?.textContent).toContain('Tavily');
    expect(partialOrder).toEqual(['exa']);

    fireEvent.click(screen.getByRole('button', { name: 'Move Tavily up' }));
    expect(emitted).toEqual([{ strategy: 'priority', order: ['tavily', 'exa'] }]);

    rerender(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['exa', 'exa'] }}
        providers={BOTH_READY}
        onChange={(next) => emitted.push(next)}
      />,
    );
    const dedupedItems = within(list).getAllByRole('listitem');
    expect(dedupedItems).toHaveLength(2);
    expect(dedupedItems[0]?.textContent).toContain('Exa');
    expect(dedupedItems[1]?.textContent).toContain('Tavily');
  });

  it('displays safe readiness states supplied by parent and suppresses malformed key strings', () => {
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
        readiness: { state: 'unreadable_key' },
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
    expect(screen.getByText('Needs attention')).toBeTruthy();
    expect(
      screen.getByText('Saved key can’t be read. Replace or remove it to use this provider.'),
    ).toBeTruthy();
    expect(
      screen.getByText(
        'Only Tavily is ready right now, so queries are sent only to Tavily until another provider is ready.',
      ),
    ).toBeTruthy();

    rerender(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['tavily', 'exa'] }}
        providers={{
          tavily: { readiness: { state: 'missing_key' } },
          exa: { readiness: { state: 'ready', source: 'household' } },
        }}
        onChange={() => {}}
      />,
    );

    expect(screen.getByText('Not configured')).toBeTruthy();
    expect(screen.getByText('Ready using the household shared key.')).toBeTruthy();
    expect(
      screen.getByText('Tavily is not ready right now, so Botroom skips it and searches with Exa.'),
    ).toBeTruthy();

    rerender(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['tavily', 'exa'] }}
        providers={{
          tavily: { readiness: { state: 'unavailable' } },
          exa: { readiness: { state: 'missing_key' } },
        }}
        onChange={() => {}}
      />,
    );

    expect(screen.getByText('Unavailable right now; skipped during search.')).toBeTruthy();
    expect(
      screen.getByText(
        'Neither provider is ready right now. Add or repair at least one provider key before bots can run web searches.',
      ),
    ).toBeTruthy();
  });

  it('locks controls during busy and unavailable states and supports keyboard strategy navigation', () => {
    const emitted: SearchRoutingValue[] = [];
    const { container, rerender } = render(
      <SearchRoutingSection
        value={{ strategy: 'priority', order: ['tavily', 'exa'] }}
        providers={BOTH_READY}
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
        providers={BOTH_READY}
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
        providers={BOTH_READY}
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
