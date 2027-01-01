import { useId, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';
import { keyed } from '@/lib';
import { InlineError } from '@/forms';
import { focusOnMount, useAction } from '@/forms';
import {
  keysLink,
  saveSearchKey,
  useWebSearchContext,
  webSearchQueryKey,
  type WebSearchSettings,
} from './web-search-api';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { buttonVariants } from '@/components/ui/button-variants';
import { cn } from '@/lib';

const KEY_INPUT: Record<string, { readonly maxLength: number; readonly placeholder: string }> = {
  treg: { maxLength: 2000, placeholder: 'treg_…' },
  exa: { maxLength: 256, placeholder: 'Paste your Exa API key' },
};
const DEFAULT_KEY_INPUT = { maxLength: 220, placeholder: 'tvly-…' };

export function SearchKeySteps({ settings }: { settings: Pick<WebSearchSettings, 'setup'> }) {
  const link = keysLink(settings.setup.keysUrl);
  return (
    <div className="flex flex-col gap-2">
      <ol className="flex list-decimal flex-col gap-1 pl-5 text-sm leading-[22px] text-foreground/90">
        {keyed(settings.setup.steps, (step) => step).map(({ key, item }) => (
          <li key={key} className="pl-1">
            {item}
          </li>
        ))}
      </ol>
      {settings.setup.cost && (
        <p className="text-sm text-muted-foreground">What it costs: {settings.setup.cost}</p>
      )}
      {link && (
        <a
          href={link}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(buttonVariants({ variant: 'outline' }), 'w-fit')}
        >
          {settings.setup.linkLabel}
          <ExternalLink aria-hidden className="size-3.5" strokeWidth={1.75} />
        </a>
      )}
    </div>
  );
}

export function SearchKeyDisclosure({
  label,
  excluded = false,
}: {
  label: string;
  excluded?: boolean;
}) {
  return (
    <p className="text-sm leading-5 text-muted-foreground">
      {excluded
        ? `Your search routing excludes ${label}, so bots will not send searches to it. If you change routing to include ${label}, ${label} will receive the search query and bill your account according to your plan.`
        : `When your bots use ${label}, ${label} receives the search query and bills your account according to your plan.`}
    </p>
  );
}

export function SearchKeyForm({
  settings,
  mode = 'add',
  busy = false,
  onSave,
  onDone,
  onCancel,
}: {
  settings: Pick<
    WebSearchSettings,
    'provider' | 'label' | 'verification' | 'verificationNote' | 'householdCanUse'
  >;
  mode?: 'add' | 'connect' | 'replace';
  busy?: boolean;
  onSave?: (provider: string, key: string) => Promise<boolean>;
  onDone: () => void;
  onCancel?: () => void;
}) {
  const client = useQueryClient();
  const context = useWebSearchContext();
  const action = useAction();
  const [value, setValue] = useState('');
  const fieldId = useId();
  const firstUse = settings.verification === 'first_use';
  const inputProps = KEY_INPUT[settings.provider] ?? DEFAULT_KEY_INPUT;
  const saveLabels = firstUse ? ['Save key', 'Saving…'] : ['Check and save', 'Checking…'];
  const [idleLabel, pendingLabel] = mode === 'connect' ? ['Connect', 'Connecting…'] : saveLabels;
  const pending = action.pending === 'key';
  const locked = pending || busy;
  const usage =
    settings.householdCanUse === true
      ? 'Your household can use it until they add their own'
      : 'Only your requests use it';
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const key = value;
    const queryKey = webSearchQueryKey(context);
    let saved = false;
    void action
      .run('key', async () => {
        if (onSave) {
          saved = await onSave(settings.provider, key);
          return;
        }
        client.setQueryData(queryKey, await saveSearchKey(settings.provider, key));
        saved = true;
      })
      .then(() => {
        if (!saved) return;
        setValue('');
        onDone();
      });
  };
  return (
    <form
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !onCancel) return;
        event.preventDefault();
        event.stopPropagation();
        if (!locked) onCancel();
      }}
      className="flex flex-col gap-2"
      data-search-key-form
    >
      <Label htmlFor={fieldId}>
        {mode === 'replace' ? `New ${settings.label} API key` : `${settings.label} API key`}
      </Label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          id={fieldId}
          type="password"
          autoComplete="off"
          spellCheck={false}
          maxLength={inputProps.maxLength}
          placeholder={inputProps.placeholder}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          ref={focusOnMount}
        />
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button type="submit" size="lg" disabled={locked || !value.trim()}>
            {pending ? pendingLabel : idleLabel}
          </Button>
          {onCancel && (
            <Button
              type="button"
              variant="outline"
              size="lg"
              disabled={locked}
              onClick={() => {
                setValue('');
                onCancel();
              }}
            >
              Cancel
            </Button>
          )}
        </div>
      </div>
      <InlineError message={action.error} className="px-0" />
      <p className="text-sm text-muted-foreground">
        {firstUse
          ? `${settings.verificationNote ?? 'Saved locally, checked on first use.'} Botroom stores it encrypted without calling ${settings.label} yet. ${usage}, and you’ll only see its last four characters.`
          : `Botroom checks it with ${settings.label}, then stores it encrypted. ${usage}, and you’ll only see its last four characters.`}
      </p>
    </form>
  );
}
