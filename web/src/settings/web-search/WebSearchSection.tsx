import { Fragment, useEffect, useRef, useState } from 'react';
import { notifyManager, useQueryClient } from '@tanstack/react-query';
import { ApiError, errorMessage } from '@/data';
import { useSettingsNavigation } from '@/routes';
import { ConfirmDialog, Group, Help, InlineError, Row, SectionTitle, StorageNotice } from '@/forms';
import {
  CORRUPT_SEARCH_PREFERENCE_CODE,
  SearchKeyForm,
  SearchKeySteps,
  removeSearchKey,
  saveSearchKey,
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

type WebSearchMutation = 'key' | 'routing' | 'treg';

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
  const [editingProvider, setEditingProvider] = useState<string | null>(null);
  const [removingProvider, setRemovingProvider] = useState<string | null>(null);
  const [pendingMutation, setPendingMutation] = useState<WebSearchMutation | null>(null);
  const [providerError, setProviderError] = useState<string | null>(null);
  const [routingError, setRoutingError] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const providers: readonly SearchProviderItem[] = data.exa ? [data, data.exa] : [data];
  const removingItem = providers.find((item) => item.provider === removingProvider) ?? null;
  const anyBusy = pendingMutation !== null;

  const runMutation = async (
    kind: WebSearchMutation,
    work: () => Promise<WebSearchSettings>,
  ): Promise<boolean> => {
    if (inFlightRef.current) return false;
    inFlightRef.current = true;
    setPendingMutation(kind);
    const queryKey = webSearchQueryKey(context);
    try {
      const updated = await work();
      await new Promise<void>((resolve) => {
        notifyManager.batch(() => {
          client.setQueryData(queryKey, updated);
          notifyManager.schedule(resolve);
        });
      });
      return true;
    } catch (error) {
      if (isCorruptSearchPreferenceError(error)) onCorrupt(error);
      throw error;
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setPendingMutation(null);
    }
  };

  const updateRouting = (next: SearchRoutingPreference | null) => {
    setRoutingError(null);
    void runMutation('routing', () => saveSearchRouting(next)).catch((error) => {
      if (mountedRef.current) setRoutingError(errorMessage(error));
    });
  };

  const removeProviderKey = (providerId: string) => {
    setProviderError(null);
    void runMutation('key', () => removeSearchKey(providerId)).catch((error) => {
      if (mountedRef.current) setProviderError(errorMessage(error));
    });
  };

  const showRouting = data.exa !== undefined || data.routing !== undefined;

  return (
    <>
      <div className="flex flex-col gap-2">
        <Group title={data.exa ? 'Search providers' : 'Search provider'}>
          {providers.map((item) => {
            const editing = editingProvider === item.provider;
            const excluded =
              data.routing != null && !data.routing.order.some((id) => id === item.provider);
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
                    {!item.connected && (
                      <>
                        <SearchKeySteps settings={item} />
                        <p className="text-sm leading-5 text-muted-foreground">
                          {excluded
                            ? `Your search routing excludes ${item.label}, so bots will not send searches to it. If you change routing to include ${item.label}, ${item.label} will receive the search query and bill your account according to your plan.`
                            : `When your bots use ${item.label}, ${item.label} receives the search query and bills your account according to your plan.`}
                        </p>
                      </>
                    )}
                    <SearchKeyForm
                      settings={item}
                      mode={item.connected ? 'replace' : 'connect'}
                      busy={anyBusy}
                      onSave={(target, key) => runMutation('key', () => saveSearchKey(target, key))}
                      onDone={() => setEditingProvider(null)}
                      onCancel={() => setEditingProvider(null)}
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
        <InlineError message={providerError} />
      </div>
      {showRouting && (
        <SearchRoutingSection
          value={data.routing ?? null}
          providers={providerReadinessFromSettings(data)}
          busy={anyBusy}
          busyLabel={
            pendingMutation === 'routing' ? 'Saving search routing…' : 'Updating search settings…'
          }
          error={routingError}
          onChange={updateRouting}
        />
      )}
      {data.treg && (
        <TregSettings
          status={data.treg}
          storage={data.storage}
          busy={anyBusy}
          onMutate={(work) => runMutation('treg', work)}
        />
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
