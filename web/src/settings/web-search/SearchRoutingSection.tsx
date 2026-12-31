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
  describeStrategyDisclosure,
  normalizeProviderOrder,
  type SearchProviderReadinessMap,
  type SearchRoutingValue,
  type SearchStrategy,
} from './search-routing-model';

type StrategyOption = {
  readonly value: SearchStrategy;
  readonly title: string;
  readonly description: string;
};

const STRATEGY_OPTIONS: readonly StrategyOption[] = [
  {
    value: 'priority',
    title: 'Priority order (sequential fallback)',
    description:
      'Send each query to your top provider first. Only query the next provider if the first is unavailable, fails, reaches a limit, or returns no results.',
  },
  {
    value: 'blend',
    title: 'Blend results (parallel search)',
    description:
      'Send each query to every ready provider in parallel and merge results in your chosen order. Uses quota on each provider queried.',
  },
];

export type SearchRoutingSectionProps = {
  readonly value: SearchRoutingValue;
  readonly providers: SearchProviderReadinessMap;
  readonly onChange: (value: SearchRoutingValue) => void;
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
  const strategyId = useId();
  const normalizedOrder = normalizeProviderOrder(value.order);
  const disabled = busy || unavailable;
  const disclosure = describeStrategyDisclosure(value.strategy, normalizedOrder, providers);

  const handleStrategyValueChange = (next: unknown) => {
    if (disabled || (next !== 'priority' && next !== 'blend') || next === value.strategy) return;
    onChange({
      strategy: next,
      order: normalizedOrder,
    });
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
        <FieldSet disabled={disabled} className="gap-2.5 px-3.5 py-3">
          <FieldLegend variant="label" className="mb-0 text-sm font-medium text-foreground">
            Search strategy
          </FieldLegend>
          <RadioGroup
            aria-label="Search strategy"
            value={value.strategy}
            disabled={disabled}
            onValueChange={handleStrategyValueChange}
            className="gap-2"
          >
            {STRATEGY_OPTIONS.map((option) => {
              const optionId = `${strategyId}-${option.value}`;
              return (
                <FieldLabel key={option.value} htmlFor={optionId}>
                  <Field orientation="horizontal">
                    <RadioGroupItem id={optionId} value={option.value} disabled={disabled} />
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
      </Group>
      <div className="flex flex-col gap-1.5">
        <Help>{disclosure.execution}</Help>
        <Help>{disclosure.cost}</Help>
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
