import { useId, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle,
} from '@/components/ui/field';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Button } from '@/components/ui/button';
import { Group, InlineError, Row, StatusDot } from '@/forms';
import { cn } from '@/lib';
import { SearchProviderOrderList } from './SearchProviderOrderList';
import {
  describeProviderReadiness,
  describeRoutingSummary,
  normalizeProviderOrder,
  providerLabel,
  routingModeOf,
  type NormalizedProviderOrder,
  type SearchProviderId,
  type SearchProviderReadinessMap,
  type SearchRoutingMode,
  type SearchRoutingPreference,
  type SearchRoutingValue,
} from './search-routing-model';

type ModeOption = {
  readonly value: SearchRoutingMode;
  readonly title: string;
  readonly description: string;
};

const MODE_OPTIONS: readonly ModeOption[] = [
  {
    value: 'automatic',
    title: 'Automatic (default)',
    description: 'Use the available search providers for this account.',
  },
  {
    value: 'single',
    title: 'One provider only',
    description: 'Send searches to one chosen provider with no fallback to the other.',
  },
  {
    value: 'priority',
    title: 'Priority order',
    description: 'Try both providers sequentially in the order below.',
  },
  {
    value: 'blend',
    title: 'Blend results',
    description: 'Query both ready account providers in parallel and merge results.',
  },
];

const PROVIDER_IDS: readonly SearchProviderId[] = ['tavily', 'exa'];

export type SearchRoutingSectionProps = {
  readonly value: SearchRoutingValue | null;
  readonly providers: SearchProviderReadinessMap;
  readonly onChange: (value: SearchRoutingPreference | null) => void;
  readonly busy?: boolean;
  readonly busyLabel?: string;
  readonly unavailable?: boolean;
  readonly unavailableReason?: string;
  readonly error?: string | null;
  readonly title?: string;
};

function nextRoutingPreference(
  mode: SearchRoutingMode | null,
  order: NormalizedProviderOrder | null,
  next: unknown,
): SearchRoutingPreference | null | undefined {
  if (next !== 'automatic' && next !== 'single' && next !== 'priority' && next !== 'blend')
    return undefined;
  if (next === mode) return undefined;
  if (next === 'automatic') return null;
  const primary: SearchProviderId = order?.[0] ?? 'tavily';
  if (next === 'single') return { strategy: 'priority', order: [primary] };
  if (order?.length === 2) return { strategy: next, order: [order[0], order[1]] };
  return { strategy: next, order: primary === 'exa' ? ['exa', 'tavily'] : ['tavily', 'exa'] };
}

export function SearchRoutingSection({
  value,
  providers,
  onChange,
  busy = false,
  busyLabel = 'Saving search routing…',
  unavailable = false,
  unavailableReason = 'Search routing settings are currently unavailable.',
  error = null,
  title = 'Search routing',
}: SearchRoutingSectionProps) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const summary = describeRoutingSummary(value, providers);

  let headerAction: ReactNode = null;
  if (busy) {
    headerAction = (
      <Badge variant="secondary" role="status" aria-live="polite">
        {busyLabel}
      </Badge>
    );
  } else if (unavailable) {
    headerAction = <Badge variant="outline">Unavailable</Badge>;
  }

  return (
    <div className="flex flex-col gap-2" aria-busy={busy ? true : undefined}>
      <Group title={title} action={headerAction}>
        {unavailable && (
          <Row
            label={
              <span className="flex items-center gap-2">
                <StatusDot tone="offline" />
                Routing changes unavailable
              </span>
            }
            help={unavailableReason}
          />
        )}
        <Row label={summary.label} help={summary.detail} className="max-sm:flex-wrap">
          <Button
            type="button"
            variant="outline"
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => setOpen((current) => !current)}
          >
            {open ? 'Hide routing' : 'Change routing'}
            <ChevronDown
              aria-hidden
              className={cn('size-3.5 transition-transform duration-[120ms]', open && 'rotate-180')}
              strokeWidth={1.75}
            />
          </Button>
        </Row>
        <div id={panelId} hidden={!open} className="flex flex-col divide-y divide-border/70">
          {open && (
            <RoutingControls
              value={value}
              providers={providers}
              disabled={busy || unavailable}
              onChange={onChange}
            />
          )}
        </div>
      </Group>
      <InlineError message={error} />
    </div>
  );
}

function RoutingControls({
  value,
  providers,
  disabled,
  onChange,
}: Pick<SearchRoutingSectionProps, 'value' | 'providers' | 'onChange'> & { disabled: boolean }) {
  const modeId = useId();
  const singleId = useId();
  const order = value === null ? null : normalizeProviderOrder(value.order);
  const mode = routingModeOf(value);
  const onModeChange = (next: unknown) => {
    if (disabled) return;
    const update = nextRoutingPreference(mode, order, next);
    if (update !== undefined) onChange(update);
  };
  const onSingleChange = (next: unknown) => {
    if (disabled || (next !== 'tavily' && next !== 'exa') || order?.[0] === next) return;
    onChange({ strategy: 'priority', order: [next] });
  };
  return (
    <>
      <FieldSet className="gap-2.5 px-3.5 py-3">
        <FieldLegend variant="label" className="mb-0 text-sm font-medium text-foreground">
          Search strategy
        </FieldLegend>
        <RadioGroup
          aria-label="Search strategy"
          value={mode ?? ''}
          disabled={disabled}
          onValueChange={onModeChange}
          className="gap-2"
        >
          {MODE_OPTIONS.map((option) => {
            const optionId = `${modeId}-${option.value}`;
            return (
              <FieldLabel key={option.value} htmlFor={optionId}>
                <Field orientation="horizontal">
                  <RadioGroupItem id={optionId} value={option.value} />
                  <FieldContent>
                    <FieldTitle>{option.title}</FieldTitle>
                    <FieldDescription>{option.description}</FieldDescription>
                  </FieldContent>
                </Field>
              </FieldLabel>
            );
          })}
        </RadioGroup>
      </FieldSet>
      {mode === 'single' && order?.length === 1 && (
        <FieldSet className="gap-2.5 px-3.5 py-3">
          <FieldLegend variant="label" className="mb-0 text-sm font-medium text-foreground">
            Only search with
          </FieldLegend>
          <RadioGroup
            aria-label="Only search with"
            value={order[0]}
            disabled={disabled}
            onValueChange={onSingleChange}
            className="gap-2"
          >
            {PROVIDER_IDS.map((providerId) => {
              const optionId = `${singleId}-${providerId}`;
              const entry = providers[providerId];
              const label = providerLabel(providerId, providers);
              const presentation = describeProviderReadiness(entry.readiness);
              return (
                <FieldLabel key={providerId} htmlFor={optionId}>
                  <Field orientation="horizontal">
                    <RadioGroupItem id={optionId} value={providerId} />
                    <FieldContent>
                      <FieldTitle className="flex flex-wrap items-center gap-2">
                        <StatusDot tone={presentation.tone} />
                        <span>{label}</span>
                        <Badge
                          variant={
                            entry.readiness.state === 'unreadable_key' ? 'destructive' : 'outline'
                          }
                        >
                          {presentation.badgeLabel}
                        </Badge>
                      </FieldTitle>
                      <FieldDescription>{presentation.summary}</FieldDescription>
                    </FieldContent>
                  </Field>
                </FieldLabel>
              );
            })}
          </RadioGroup>
        </FieldSet>
      )}
      {(mode === 'priority' || mode === 'blend') && value !== null && order?.length === 2 && (
        <div>
          <SearchProviderOrderList
            strategy={value.strategy}
            order={order}
            providers={providers}
            disabled={disabled}
            onChange={(next) => onChange({ strategy: value.strategy, order: next })}
          />
        </div>
      )}
    </>
  );
}
