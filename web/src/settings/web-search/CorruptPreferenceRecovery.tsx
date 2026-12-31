import { Button } from '@/components/ui/button';
import { Group, InlineError, Row, StatusDot, useAction } from '@/forms';
import { saveSearchRouting, type WebSearchSettings } from '@/web-search';

export function CorruptPreferenceRecovery({
  message,
  onRecovered,
  onRetry,
}: {
  readonly message: string;
  readonly onRecovered: (data: WebSearchSettings) => void;
  readonly onRetry?: () => void;
}) {
  const action = useAction();
  const busy = !!action.pending;

  const resetToAutomatic = () => {
    void action.run('reset', async () => {
      onRecovered(await saveSearchRouting(null));
    });
  };

  return (
    <div className="flex flex-col gap-2">
      <Group title="Search routing recovery">
        <Row
          label={
            <span className="flex items-center gap-2">
              <StatusDot tone="attention" />
              Saved search routing can’t be read
            </span>
          }
          help={`${message} Resetting restores Automatic mode and keeps your saved keys, Treg settings, and spend history.`}
        >
          <div className="flex flex-wrap items-center gap-2">
            <Button disabled={busy} onClick={resetToAutomatic}>
              {busy ? 'Resetting…' : 'Reset to automatic'}
            </Button>
            {onRetry && (
              <Button variant="outline" disabled={busy} onClick={onRetry}>
                Try again
              </Button>
            )}
          </div>
        </Row>
      </Group>
      <InlineError message={action.error} />
    </div>
  );
}
