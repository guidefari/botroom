import { useState } from 'react';
import { Check, Globe } from 'lucide-react';
import { useSettingsNavigation } from '@/routes';
import { StorageNotice } from '@/forms';
import { dismiss, useDismissed } from '@/lib';
import { SearchKeyForm, SearchKeySteps } from './SearchKeyForm';
import { readSearchReadiness } from './search-readiness';
import { useWebSearchSettings } from './web-search-api';
import { Button } from '@/components/ui/button';
import { FieldError } from '@/components/ui/field';
import { Card } from '@/components/ui/card';

function lowerFirst(value: string): string {
  return value.charAt(0).toLowerCase() + value.slice(1);
}

export function SearchSetupCard({ id, resumable = false }: { id: string; resumable?: boolean }) {
  const nav = useSettingsNavigation();
  const query = useWebSearchSettings();
  const [adding, setAdding] = useState(false);
  const dismissed = useDismissed();
  const data = query.data;
  if (dismissed.has(id)) return null;
  const notNow = (
    <Button variant="ghost" onClick={() => dismiss(id)}>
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
        className="mt-1 mb-2 ml-6 max-w-[560px]"
      >
        <FieldError>Couldn’t load web search setup.</FieldError>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => void query.refetch()}>Try again</Button>
          <Button variant="outline" onClick={() => nav.open('web-search')}>
            Web search settings
          </Button>
          {notNow}
        </div>
      </Card>
    );
  }
  const { provider, outcome } = readSearchReadiness(data);
  if (outcome === 'ready') {
    return (
      <div
        data-search-setup="ready"
        className="mt-1 mb-2 ml-6 flex items-center gap-2 text-sm text-muted-foreground"
      >
        <Check aria-hidden className="size-3.5" strokeWidth={2} />
        {resumable
          ? 'Web search is set up. Botroom resumes this request if it is still eligible.'
          : 'Web search is set up. This request does not resume automatically. Ask again to search.'}
      </div>
    );
  }
  const exa = data.exa;
  const label = provider === 'exa' ? (exa?.label ?? 'Exa') : data.label;
  const household = provider === 'tavily' && data.usingHouseholdKey && !data.connected;
  const hostOnly = provider === 'exa' && exa?.hostConfigured === true && !exa.connected;
  let title = 'Web search needs a provider';
  let intro = `Your account has no search provider yet. ${data.label} is the default: ${lowerFirst(data.price)}`;
  if (outcome === 'unreadable') {
    title = 'Web search key can’t be read';
    intro = household
      ? `The household’s ${label} key can’t be read. Ask the household owner to replace it in Web search settings.`
      : `Your saved ${label} key can’t be read. Replace it in Web search settings to search again.`;
  } else if (outcome === 'unavailable') {
    title = 'Web search provider unavailable';
    if (hostOnly) {
      intro = `${label} is selected for web searches, but host-configured ${label} only applies to Automatic. Add your own ${label} key or change your search routing in Web search settings.`;
    } else if (provider === 'tavily') {
      intro = `${label} is selected for web searches, but it isn’t set up. ${lowerFirst(data.price)}`;
    } else {
      intro = `${label} is selected for web searches, but it isn’t set up. Add your ${label} key or change your search routing in Web search settings.`;
    }
  }
  const addKey = provider === 'tavily' && (outcome === 'missing' || outcome === 'unavailable');
  const replace = outcome === 'unreadable' && !household;
  const canResume = resumable && data.storage && (addKey || (outcome === 'unavailable' && !!exa));
  return (
    <Card
      render={<section />}
      data-search-setup="needed"
      aria-label={title}
      className="mt-1 mb-2 ml-6 max-w-[560px]"
    >
      <div className="flex items-center gap-2.5">
        <Globe aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
        <h3 className="text-[15px] font-medium">{title}</h3>
      </div>
      <p className="text-sm leading-5 text-muted-foreground">{intro}</p>
      {addKey && <SearchKeySteps settings={data} />}
      {canResume && (
        <p className="text-sm leading-5 text-muted-foreground">
          After you add the key, Botroom resumes this request once if it is still eligible. You do
          not need to ask again.
        </p>
      )}
      {addKey && adding ? (
        <SearchKeyForm
          settings={data}
          onDone={() => setAdding(false)}
          onCancel={() => setAdding(false)}
        />
      ) : (
        <div className="flex flex-wrap gap-2">
          {addKey && (
            <Button disabled={!data.storage} onClick={() => setAdding(true)}>
              Add key
            </Button>
          )}
          <Button variant={addKey ? 'outline' : 'default'} onClick={() => nav.open('web-search')}>
            {replace ? `Replace ${label} key` : 'Web search settings'}
          </Button>
          {notNow}
        </div>
      )}
      <StorageNotice available={data.storage} className="px-0" />
    </Card>
  );
}
