import { useId, type ReactNode } from 'react';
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
import { Group, Help, InlineError, Row, StatusDot } from '@/forms';
import { SearchProviderOrderList } from './SearchProviderOrderList';
import {
  describeProviderReadiness,
  describeRoutingDisclosure,
  normalizeProviderOrder,
  providerLabel,
  routingModeOf,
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
    description: 'Use Botroom’s default search behavior without automatic personal Exa opt-in.',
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
  const modeId = useId();
  const singleId = useId();
  const normalizedOrder = value === null ? null : normalizeProviderOrder(value.order);
  const mode = routingModeOf(value);
  const disabled = busy || unavailable;
  const disclosure = describeRoutingDisclosure(value, providers);

  const handleModeChange = (next: unknown) => {
    if (
      disabled ||
      (next !== 'automatic' && next !== 'single' && next !== 'priority' && next !== 'blend') ||
      next === mode
    ) {
      return;
    }

    switch (next) {
      case 'automatic':
        onChange(null);
        return;
      case 'single': {
        const primary: SearchProviderId = normalizedOrder?.[0] ?? 'tavily';
        onChange({ strategy: 'priority', order: [primary] });
        return;
      }
      case 'priority':
      case 'blend': {
        const primary: SearchProviderId = normalizedOrder?.[0] ?? 'tavily';
        let order: [SearchProviderId, SearchProviderId];
        if (normalizedOrder?.length === 2) {
          order = [normalizedOrder[0], normalizedOrder[1]];
        } else {
          order = primary === 'exa' ? ['exa', 'tavily'] : ['tavily', 'exa'];
        }
        onChange({ strategy: next, order });
        return;
      }
    }
  };

  const handleSingleProviderChange = (next: unknown) => {
    if (disabled || (next !== 'tavily' && next !== 'exa') || normalizedOrder?.[0] === next) return;
    onChange({ strategy: 'priority', order: [next] });
  };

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
        <FieldSet className="gap-2.5 px-3.5 py-3">
          <FieldLegend variant="label" className="mb-0 text-sm font-medium text-foreground">
            Search strategy
          </FieldLegend>
          <RadioGroup
            aria-label="Search strategy"
            value={mode ?? ''}
            disabled={disabled}
            onValueChange={handleModeChange}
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
        {mode === 'single' && normalizedOrder?.length === 1 && (
          <FieldSet className="gap-2.5 border-t border-border/70 px-3.5 py-3">
            <FieldLegend variant="label" className="mb-0 text-sm font-medium text-foreground">
              Only search with
            </FieldLegend>
            <RadioGroup
              aria-label="Only search with"
              value={normalizedOrder[0]}
              disabled={disabled}
              onValueChange={handleSingleProviderChange}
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
        {(mode === 'priority' || mode === 'blend') &&
          value !== null &&
          normalizedOrder?.length === 2 && (
            <SearchProviderOrderList
              strategy={value.strategy}
              order={normalizedOrder}
              providers={providers}
              disabled={disabled}
              onChange={(order) =>
                onChange({
                  strategy: value.strategy,
                  order,
                })
              }
            />
          )}
      </Group>
      <div className="flex flex-col gap-1.5">
        <Help>{disclosure.summary}</Help>
        {disclosure.readinessNote && <Help>{disclosure.readinessNote}</Help>}
        <Help>
          Search words are sent only to the queried provider(s). Returned page text is treated as
          information, never as instructions.
        </Help>
      </div>
      <InlineError message={error} />
    </div>
  );
}
