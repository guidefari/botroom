import { queryOptions, useQuery } from '@tanstack/react-query';
import { CORRUPT_SEARCH_PREFERENCE_CODE } from '../../../contracts/generated/client.generated.mjs';
import type {
  SearchRoutingPreference,
  WebSearch,
  WebSearchExa,
} from '../../../contracts/generated/api-types.generated.ts';
import {
  readWebSearch,
  removeSearchKey as removeSearchKeyV1,
  setSearchKey,
  setSearchRouting,
} from '@/data';
import { useWorkspace } from '@/workspace-context';

export { CORRUPT_SEARCH_PREFERENCE_CODE };
export type { SearchRoutingPreference };
export type WebSearchSettings = WebSearch;
export type WebSearchExaSettings = WebSearchExa;

export const webSearchKey = ['web-search'] as const;
export const webSearchQueryKey = (context?: string) =>
  context ? (['web-search', context] as const) : webSearchKey;

export const loadWebSearch = (signal?: AbortSignal) => readWebSearch(signal);
export const webSearchQuery = (context?: string) =>
  queryOptions({
    queryKey: webSearchQueryKey(context),
    queryFn: ({ signal }) => loadWebSearch(signal),
    staleTime: context ? 30_000 : 0,
    gcTime: context ? 300_000 : 0,
    retry: false,
  });

export function useWebSearchContext(): string | undefined {
  const { state } = useWorkspace();
  return state.attention?.context;
}

export function useWebSearchSettings() {
  const context = useWebSearchContext();
  return useQuery(webSearchQuery(context));
}

export const saveSearchKey = (provider: string, key: string) => setSearchKey({ provider, key });
export const removeSearchKey = (provider: string) => removeSearchKeyV1({ provider });
export const saveSearchRouting = (routing: SearchRoutingPreference | null) =>
  setSearchRouting({ routing });

export function keysLink(url: string): string | null {
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}
