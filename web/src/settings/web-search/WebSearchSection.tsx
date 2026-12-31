import { Fragment, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, errorMessage } from '@/data';
import { useSettingsNavigation } from '@/routes';
import {
  ConfirmDialog,
  Group,
  Help,
  InlineError,
  Row,
  SectionTitle,
  StorageNotice,
  useAction,
} from '@/forms';
import {
  CORRUPT_SEARCH_PREFERENCE_CODE,
  SearchKeyForm,
  SearchKeySteps,
  removeSearchKey,
  saveSearchRouting,
  useWebSearchContext,
  useWebSearchSettings,
  webSearchQueryKey,
  type SearchRoutingPreference,
  type WebSearchSettings,
} from '@/web-search';
import { CorruptPreferenceRecovery } from './CorruptPreferenceRecovery';
import { TregSettings } from './TregSettings';
import { SearchProviderRow } from './SearchProviderRow';
import { SearchRoutingSection } from './SearchRoutingSection';
import { searchSpend, type SearchProviderItem } from './search-provider-words';
import { providerReadinessFromSettings } from './search-routing-model';
import { Button } from '@/components/ui/button';

function isCorruptSearchPreferenceError(error: unknown): boolean {
  return error instanceof ApiError && error.code === CORRUPT_SEARCH_PREFERENCE_CODE;
}

export function WebSearchSection() {
  const client = useQueryClient();
  const context = useWebSearchContext();
  const query = useWebSearchSettings();
  const [corruptMutation, setCorruptMutation] = useState<{
    readonly context: string | undefined;
    readonly message: string;
  } | null>(null);

  const activeCorruptMutation =
    corruptMutation && corruptMutation.context === context ? corruptMutation.message : null;
  const corruptReadMessage =
    query.isError && isCorruptSearchPreferenceError(query.error) ? errorMessage(query.error) : null;
  const corruptMessage = corruptReadMessage ?? activeCorruptMutation;
  const data = query.data;

  const handleRecovered = (targetContext: string | undefined, fresh: WebSearchSettings) => {
    client.setQueryData(webSearchQueryKey(targetContext), fresh);
    setCorruptMutation((current) => (current?.context === targetContext ? null : current));
  };

  let body;
  if (corruptMessage) {
    const recoveryContext = context;
    body = (
      <CorruptPreferenceRecovery
        key={context ?? 'default'}
        message={corruptMessage}
        onRecovered={(fresh) => handleRecovered(recoveryContext, fresh)}
        onRetry={() => {
          setCorruptMutation((current) => (current?.context === recoveryContext ? null : current));
          void query.refetch();
        }}
      />
    );
  } else if (data) {
    body = (
      <Loaded
        key={context ?? 'default'}
        data={data}
        context={context}
        onCorrupt={(error) => setCorruptMutation({ context, message: errorMessage(error) })}
      />
    );
  } else if (query.isPending) {
    body = (
      <Group title="Search provider">
        <Row label="Web search" help="Checking…" />
      </Group>
    );
  } else {
    body = (
      <Group title="Search provider">
        <Row label="Couldn’t load your web search settings" help={errorMessage(query.error)}>
          <Button variant="outline" onClick={() => void query.refetch()}>
            Try again
          </Button>
        </Row>
      </Group>
    );
  }

  return (
    <div className="flex flex-col gap-7">
      <SectionTitle>Web search</SectionTitle>
      {body}
    </div>
  );
}

function Loaded({
  data,
  context,
  onCorrupt,
}: {
  data: WebSearchSettings;
  context: string | undefined;
  onCorrupt: (error: unknown) => void;
}) {
  const client = useQueryClient();
  const nav = useSettingsNavigation();
  const keyAction = useAction();
  const routingAction = useAction();
  const [editingProvider, setEditingProvider] = useState<string | null>(null);
  const [removingProvider, setRemovingProvider] = useState<string | null>(null);
  const [pendingRoutingFrom, setPendingRoutingFrom] = useState<WebSearchSettings | null>(null);

  const providers: readonly SearchProviderItem[] = data.exa ? [data, data.exa] : [data];
  const removingItem = providers.find((item) => item.provider === removingProvider) ?? null;
  const routingBusy = !!routingAction.pending || pendingRoutingFrom === data;
  const anyBusy = !!keyAction.pending || routingBusy;

  const forwardIfCorrupt = (error: unknown) => {
    if (isCorruptSearchPreferenceError(error)) onCorrupt(error);
  };

  const updateRouting = (next: SearchRoutingPreference | null) => {
    const queryKey = webSearchQueryKey(context);
    const snapshotBefore = data;
    void routingAction.run('routing', async () => {
      try {
        const updated = await saveSearchRouting(next);
        setPendingRoutingFrom(snapshotBefore);
        client.setQueryData(queryKey, updated);
      } catch (error) {
        forwardIfCorrupt(error);
        throw error;
      }
    });
  };

  const removeProviderKey = (providerId: string) => {
    const queryKey = webSearchQueryKey(context);
    void keyAction.run('remove', async () => {
      try {
        client.setQueryData(queryKey, await removeSearchKey(providerId));
      } catch (error) {
        forwardIfCorrupt(error);
        throw error;
      }
    });
  };

  const showRouting = data.exa !== undefined || data.routing !== undefined;

  return (
    <>
      <div className="flex flex-col gap-2">
        <Group title={data.exa ? 'Search providers' : 'Search provider'}>
          {providers.map((item) => {
            const editing = editingProvider === item.provider;
            return (
              <Fragment key={item.provider}>
                <SearchProviderRow
                  data={item}
                  busy={anyBusy}
                  editing={editing}
                  onEdit={() => setEditingProvider(item.provider)}
                  onRemove={() => setRemovingProvider(item.provider)}
                />
                {editing && (
                  <div className="flex flex-col gap-4 px-4 py-3">
                    {!item.connected && <SearchKeySteps settings={item} />}
                    <SearchKeyForm
                      settings={item}
                      replacing={item.connected}
                      onDone={() => setEditingProvider(null)}
                      onCancel={() => setEditingProvider(null)}
                      onError={forwardIfCorrupt}
                    />
                  </div>
                )}
              </Fragment>
            );
          })}
        </Group>
        <StorageNotice available={data.storage} />
        <Help>
          {data.exa
            ? 'A bot’s search words are sent only to the search provider used for that query. Account Exa keys stay on your account and are not shared with your household. Page text that comes back is treated as information, never as instructions.'
            : `A bot’s search words are sent to ${data.label}. Page text that comes back is treated as information, never as instructions.`}
        </Help>
        <InlineError message={keyAction.error} />
      </div>
      {showRouting && (
        <SearchRoutingSection
          value={data.routing ?? null}
          providers={providerReadinessFromSettings(data)}
          busy={anyBusy}
          busyLabel={routingBusy ? 'Saving search routing…' : 'Updating search settings…'}
          error={routingAction.error}
          onChange={updateRouting}
        />
      )}
      {data.treg && (
        <TregSettings status={data.treg} storage={data.storage} onError={forwardIfCorrupt} />
      )}
      <Group title="Usage">
        <Row label="Spent on search" help={searchSpend(data.budget)}>
          <Button variant="outline" onClick={() => nav.show('usage')}>
            Usage
          </Button>
        </Row>
      </Group>
      <ConfirmDialog
        open={removingItem !== null}
        onOpenChange={(open) => {
          if (!open) setRemovingProvider(null);
        }}
        title={removingItem ? `Remove your ${removingItem.label} key?` : ''}
        description="This removes your key for this provider. Other search settings and your spend history stay the same."
        confirmLabel="Remove key"
        onConfirm={() => {
          const target = removingItem?.provider;
          setRemovingProvider(null);
          if (target) removeProviderKey(target);
        }}
      />
    </>
  );
}
