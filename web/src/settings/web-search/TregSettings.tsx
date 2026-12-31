import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { setSearchKey } from '@/data';
import { ConfirmDialog, Group, InlineError, Row, useAction } from '@/forms';
import { Switch } from '@/components/ui/switch';
import {
  SearchKeyForm,
  removeSearchKey,
  useWebSearchContext,
  webSearchQueryKey,
  type WebSearchSettings,
} from '@/web-search';
import { KeyRowActions } from '../KeyRowActions';

const provider = { provider: 'treg', label: 'Treg' };

function tregKeyHelp(status: NonNullable<WebSearchSettings['treg']>) {
  if (!status.connected)
    return (
      <>
        <a href="https://treg.to/free" target="_blank" rel="noreferrer" className="underline">
          Get a free Treg key
        </a>{' '}
        and save it here to turn on Treg.
      </>
    );
  if (!status.readable) return 'Replace the unreadable key.';
  return `Key ending ${status.last4}.`;
}

export function TregSettings({
  status,
  storage,
  onError,
}: {
  status: NonNullable<WebSearchSettings['treg']>;
  storage: boolean;
  onError?: (error: unknown) => void;
}) {
  const client = useQueryClient();
  const context = useWebSearchContext();
  const action = useAction();
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const busy = !!action.pending;
  const runMutation = (name: string, work: () => Promise<WebSearchSettings>) => {
    const queryKey = webSearchQueryKey(context);
    void action.run(name, async () => {
      try {
        client.setQueryData(queryKey, await work());
      } catch (error) {
        onError?.(error);
        throw error;
      }
    });
  };
  return (
    <Group title="Social posts and product reviews">
      <Row
        label="Use Treg"
        labelFor="treg-enabled"
        help="Treg and its providers receive search terms for X and Reddit, or product IDs for Amazon and G2. Botroom only uses free calls."
      >
        <Switch
          id="treg-enabled"
          checked={status.enabled}
          disabled={busy || editing || (!status.enabled && !status.readable)}
          onCheckedChange={(enabled) =>
            runMutation('toggle', () => setSearchKey({ provider: 'treg', enabled }))
          }
        />
      </Row>
      <Row label="Treg API key" help={tregKeyHelp(status)}>
        {!editing && (
          <KeyRowActions
            saved={status.connected}
            busy={busy}
            canAdd={storage}
            addLabel="Add key"
            onEdit={() => setEditing(true)}
            onRemove={() => setRemoving(true)}
          />
        )}
      </Row>
      {editing && (
        <div className="px-4 py-3">
          <SearchKeyForm
            settings={provider}
            replacing={status.connected}
            onDone={() => setEditing(false)}
            onCancel={() => setEditing(false)}
            onError={onError}
          />
        </div>
      )}
      <InlineError message={action.error} />
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title="Remove your Treg key?"
        description="This turns off Treg and removes the key from Botroom."
        confirmLabel="Remove key"
        onConfirm={() => {
          setRemoving(false);
          runMutation('remove', () => removeSearchKey('treg'));
        }}
      />
    </Group>
  );
}
