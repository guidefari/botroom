import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Row, StatusDot } from '@/forms';
import {
  describeProviderReadiness,
  providerLabel,
  providerRoleBadge,
  type NormalizedProviderOrder,
  type SearchProviderId,
  type SearchProviderReadinessMap,
  type SearchStrategy,
} from './search-routing-model';

type FocusTarget = {
  readonly providerId: SearchProviderId;
  readonly direction: 'up' | 'down';
};

type SearchProviderOrderListProps = {
  readonly strategy: SearchStrategy;
  readonly order: NormalizedProviderOrder;
  readonly providers: SearchProviderReadinessMap;
  readonly onChange: (order: NormalizedProviderOrder) => void;
  readonly disabled: boolean;
};

export function SearchProviderOrderList({
  strategy,
  order,
  providers,
  onChange,
  disabled,
}: SearchProviderOrderListProps) {
  const orderSignature = `${order[0]},${order[1]}`;
  const [announcement, setAnnouncement] = useState('');
  const buttonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingFocusRef = useRef<FocusTarget | null>(null);

  useEffect(() => {
    const target = pendingFocusRef.current;
    if (!target) return;
    pendingFocusRef.current = null;
    const node = buttonRefs.current.get(`${target.providerId}:${target.direction}`);
    if (node && !node.disabled) {
      node.focus();
    }
  }, [orderSignature]);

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
    const canSwap = (direction === 'up' && index === 1) || (direction === 'down' && index === 0);
    if (!canSwap) return;
    const nextIndex = direction === 'up' ? 0 : 1;
    pendingFocusRef.current = {
      providerId,
      direction: nextIndex === 0 ? 'down' : 'up',
    };
    const label = providerLabel(providerId, providers);
    setAnnouncement(`Moved ${label} to position ${nextIndex + 1} of 2.`);
    onChange([order[1], order[0]]);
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
