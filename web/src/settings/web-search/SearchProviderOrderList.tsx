import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Row, StatusDot } from '@/forms';
import {
  describeProviderReadiness,
  providerLabel,
  type SearchProviderId,
  type SearchProviderReadinessMap,
  type SearchStrategy,
} from './search-routing-model';

type PendingMove = {
  readonly message: string;
  readonly previousSignature: string;
  readonly expectedSignature: string;
  readonly originKey: string;
  readonly nextKey: string;
  readonly sawBusy: boolean;
};

type SearchProviderOrderListProps = {
  readonly strategy: SearchStrategy;
  readonly order: readonly SearchProviderId[];
  readonly providers: SearchProviderReadinessMap;
  readonly onChange: (order: readonly SearchProviderId[]) => void;
  readonly disabled: boolean;
};

function providerRoleBadge(strategy: SearchStrategy, index: number): string {
  switch (strategy) {
    case 'priority':
      return index === 0 ? 'Primary' : 'Fallback';
    case 'blend':
      return index === 0 ? '1st in blend' : '2nd in blend';
  }
}

export function SearchProviderOrderList({
  strategy,
  order,
  providers,
  onChange,
  disabled,
}: SearchProviderOrderListProps) {
  const orderSignature = order.join(',');
  const [announcement, setAnnouncement] = useState('');
  const buttonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingMoveRef = useRef<PendingMove | null>(null);

  useEffect(() => {
    const pending = pendingMoveRef.current;
    if (!pending) return;

    if (disabled) {
      if (!pending.sawBusy) {
        pendingMoveRef.current = { ...pending, sawBusy: true };
      }
      return;
    }

    const originNode = buttonRefs.current.get(pending.originKey);
    const nextNode = buttonRefs.current.get(pending.nextKey);
    const active = document.activeElement;
    const focusStillOwned =
      active === null || active === document.body || active === originNode || active === nextNode;

    if (orderSignature === pending.expectedSignature) {
      pendingMoveRef.current = null;
      if (!pending.sawBusy && !focusStillOwned) return;
      setAnnouncement(pending.message);
      if (focusStillOwned && nextNode && !nextNode.disabled) {
        nextNode.focus();
      }
      return;
    }

    if (pending.sawBusy || orderSignature !== pending.previousSignature) {
      pendingMoveRef.current = null;
      if (
        pending.sawBusy &&
        orderSignature === pending.previousSignature &&
        focusStillOwned &&
        originNode &&
        !originNode.disabled
      ) {
        originNode.focus();
      }
    }
  }, [orderSignature, disabled]);

  const registerButton =
    (providerId: SearchProviderId, direction: 'up' | 'down') =>
    (node: HTMLButtonElement | null) => {
      const key = `${providerId}:${direction}`;
      if (node) {
        buttonRefs.current.set(key, node);
      } else {
        buttonRefs.current.delete(key);
      }
    };

  const handleMove = (providerId: SearchProviderId, index: number, direction: 'up' | 'down') => {
    if (disabled) return;
    const targetIndex = direction === 'up' ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= order.length) return;
    const currentItem = order[index];
    const targetItem = order[targetIndex];
    if (currentItem === undefined || targetItem === undefined) return;

    const nextOrder = order.map((item, itemIndex) => {
      if (itemIndex === index) return targetItem;
      if (itemIndex === targetIndex) return currentItem;
      return item;
    });

    let nextDirection: 'up' | 'down' = direction;
    if (targetIndex === 0) {
      nextDirection = 'down';
    } else if (targetIndex === order.length - 1) {
      nextDirection = 'up';
    }

    const label = providerLabel(providerId, providers);
    pendingMoveRef.current = {
      message: `Moved ${label} to position ${targetIndex + 1} of ${nextOrder.length}.`,
      previousSignature: orderSignature,
      expectedSignature: nextOrder.join(','),
      originKey: `${providerId}:${direction}`,
      nextKey: `${providerId}:${nextDirection}`,
      sawBusy: false,
    };

    onChange(nextOrder);
  };

  return (
    <>
      <ol aria-label="Search provider order" className="divide-y divide-border/70">
        {order.map((providerId, index) => {
          const entry = providers[providerId];
          const label = providerLabel(providerId, providers);
          const presentation = describeProviderReadiness(entry.readiness);
          const roleLabel = providerRoleBadge(strategy, index);
          const canMoveUp = !disabled && index > 0;
          const canMoveDown = !disabled && index < order.length - 1;

          return (
            <li key={providerId}>
              <Row
                label={
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="tabular w-4 shrink-0 text-muted-foreground">{index + 1}</span>
                    <StatusDot tone={presentation.tone} />
                    <span className="truncate font-medium">{label}</span>
                    <Badge variant="secondary">{roleLabel}</Badge>
                    <Badge
                      variant={
                        entry.readiness.state === 'unreadable_key' ? 'destructive' : 'outline'
                      }
                    >
                      {presentation.badgeLabel}
                    </Badge>
                  </span>
                }
                help={<span className="block pl-6">{presentation.summary}</span>}
              >
                <Button
                  ref={registerButton(providerId, 'up')}
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`Move ${label} up`}
                  disabled={!canMoveUp}
                  onClick={() => handleMove(providerId, index, 'up')}
                >
                  <ArrowUp aria-hidden className="size-4" strokeWidth={1.75} />
                </Button>
                <Button
                  ref={registerButton(providerId, 'down')}
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`Move ${label} down`}
                  disabled={!canMoveDown}
                  onClick={() => handleMove(providerId, index, 'down')}
                >
                  <ArrowDown aria-hidden className="size-4" strokeWidth={1.75} />
                </Button>
              </Row>
            </li>
          );
        })}
      </ol>
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </>
  );
}
