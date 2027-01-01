import { useState } from 'react';
import { setSearchKey } from '@/data';
import { ConfirmDialog, Group, InlineError, Row, useAction } from '@/forms';
import { Switch } from '@/components/ui/switch';
import {
  SearchKeyForm,
  removeSearchKey,
  saveSearchKey,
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
  busy,
  onMutate,
}: {
  status: NonNullable<WebSearchSettings['treg']>;
  storage: boolean;
  busy: boolean;
  onMutate: (work: () => Promise<WebSearchSettings>) => Promise<boolean>;
}) {
  const action = useAction();
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const locked = !!action.pending || busy;
  const runMutation = (name: string, work: () => Promise<WebSearchSettings>) => {
    if (locked) return;
    void action.run(name, () => onMutate(work));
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
          disabled={locked || editing || (!status.enabled && !status.readable)}
          onCheckedChange={(enabled) =>
            runMutation('toggle', () => setSearchKey({ provider: 'treg', enabled }))
          }
        />
      </Row>
      <Row label="Treg API key" help={tregKeyHelp(status)}>
        {!editing && (
          <KeyRowActions
            saved={status.connected}
            busy={locked}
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
            mode={status.connected ? 'replace' : 'add'}
            busy={locked}
            onSave={(target, key) => onMutate(() => saveSearchKey(target, key))}
            onDone={() => setEditing(false)}
            onCancel={() => setEditing(false)}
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
