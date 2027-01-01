import { useRef, useState } from 'react';
import { Check, Globe } from 'lucide-react';
import { useSettingsNavigation } from '@/routes';
import { StorageNotice } from '@/forms';
import { dismiss, useDismissed } from '@/lib';
import { SearchKeyDisclosure, SearchKeyForm, SearchKeySteps } from './SearchKeyForm';
import { readSearchReadiness } from './search-readiness';
import { useWebSearchSettings, type WebSearchSettings } from './web-search-api';
import { Button } from '@/components/ui/button';
import { FieldError } from '@/components/ui/field';
import { Card } from '@/components/ui/card';

type Readiness = ReturnType<typeof readSearchReadiness>;

function setupGuidance(data: WebSearchSettings, { provider, outcome }: Readiness) {
  const label = provider === 'exa' ? (data.exa?.label ?? 'Exa') : data.label;
  if (outcome === 'unreadable') {
    const household = provider === 'tavily' && data.usingHouseholdKey && !data.connected;
    return {
      title: 'Web search key can’t be read',
      intro: household
        ? `The household’s ${label} key can’t be read. Ask the household owner to replace it in Web search settings.`
        : `Your saved ${label} key can’t be read. Replace it in Web search settings to search again.`,
      replace: household ? null : label,
    };
  }
  if (outcome === 'unavailable') {
    const hostOnly = provider === 'exa' && data.exa?.hostConfigured && !data.exa.connected;
    return {
      title: 'Web search provider unavailable',
      intro: hostOnly
        ? `${label} is selected for web searches, but host-configured ${label} only applies to Automatic. Connect your own ${label} key or change your search routing in Web search settings.`
        : `${label} is selected for web searches, but it isn’t set up.`,
      replace: null,
    };
  }
  return {
    title: 'Web search needs a provider',
    intro: 'Your account has no search provider yet. Choose a provider to connect:',
    replace: null,
  };
}

export function SearchSetupCard({ id, resumable = false }: { id: string; resumable?: boolean }) {
  const nav = useSettingsNavigation();
  const query = useWebSearchSettings();
  const [selected, setSelected] = useState<Readiness['provider'] | null>(null);
  const restoreFocus = useRef<Readiness['provider'] | null>(null);
  const dismissed = useDismissed();
  const data = query.data;
  if (dismissed.has(id)) return null;
  const notNow = (
    <Button type="button" variant="ghost" onClick={() => dismiss(id)}>
      Not now
    </Button>
  );
  if (!data) {
    if (query.isPending) return null;
    return (
      <Card
        render={<section />}
        data-search-setup="error"
        aria-label="Web search setup"
        className="mt-1 mb-2 ml-6 max-w-[560px] max-sm:ml-0"
      >
        <FieldError>Couldn’t load web search setup.</FieldError>
        <div className="flex flex-wrap gap-2">
          <Button type="button" onClick={() => void query.refetch()}>
            Try again
          </Button>
          <Button type="button" variant="outline" onClick={() => nav.open('web-search')}>
            Web search settings
          </Button>
          {notNow}
        </div>
      </Card>
    );
  }
  const readiness = readSearchReadiness(data);
  if (readiness.outcome === 'ready') {
    return (
      <div
        data-search-setup="ready"
        className="mt-1 mb-2 ml-6 flex items-center gap-2 text-sm text-muted-foreground max-sm:ml-0"
      >
        <Check aria-hidden className="size-3.5" strokeWidth={2} />
        {resumable
          ? 'Web search is set up. Botroom resumes this request if it is still eligible.'
          : 'Web search is set up. This request does not resume automatically. Ask again to search.'}
      </div>
    );
  }
  const { title, intro, replace } = setupGuidance(data, readiness);
  const choiceList = readiness.choices.flatMap((id) => {
    const settings = id === 'exa' ? data.exa : data;
    return settings ? [{ id, settings }] : [];
  });
  const selectedChoice = choiceList.find((choice) => choice.id === selected);
  const cancel = () => {
    restoreFocus.current = selected;
    setSelected(null);
  };
  return (
    <Card
      render={<section />}
      data-search-setup="needed"
      aria-label={title}
      className="mt-1 mb-2 ml-6 max-w-[560px] max-sm:ml-0"
    >
      <div className="flex items-center gap-2.5">
        <Globe aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
        <h3 className="text-[15px] font-medium">{title}</h3>
      </div>
      <p className="text-sm leading-5 text-muted-foreground">{intro}</p>
      {selectedChoice ? (
        <>
          <SearchKeySteps settings={selectedChoice.settings} />
          <SearchKeyDisclosure label={selectedChoice.settings.label} />
          {resumable && data.storage && (
            <p className="text-sm leading-5 text-muted-foreground">
              After you add the key, Botroom resumes this request once if it is still eligible. You
              do not need to ask again.
            </p>
          )}
          <SearchKeyForm
            settings={selectedChoice.settings}
            mode="connect"
            onDone={() => setSelected(null)}
            onCancel={cancel}
          />
        </>
      ) : (
        <>
          {choiceList.length > 0 && (
            <div
              className="flex flex-col gap-2 sm:flex-row sm:flex-wrap"
              role="group"
              aria-label="Connect a search provider"
            >
              {choiceList.map((choice) => (
                <Button
                  key={choice.id}
                  ref={(node) => {
                    if (node && restoreFocus.current === choice.id) {
                      restoreFocus.current = null;
                      node.focus();
                    }
                  }}
                  type="button"
                  disabled={!data.storage}
                  className="w-full sm:w-auto"
                  onClick={() => setSelected(choice.id)}
                >
                  Connect {choice.settings.label}
                </Button>
              ))}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant={replace || !choiceList.length ? 'default' : 'outline'}
              onClick={() => nav.open('web-search')}
            >
              {replace ? `Replace ${replace} key` : 'Web search settings'}
            </Button>
            {notNow}
          </div>
        </>
      )}
      <StorageNotice available={data.storage} className="px-0" />
    </Card>
  );
}
