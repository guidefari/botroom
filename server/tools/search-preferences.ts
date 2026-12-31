import type { DatabaseSync } from 'node:sqlite';
import {
  CORRUPT_SEARCH_PREFERENCE_CODE,
  SearchRoutingPreference,
  z,
  type SearchRoutingPreferenceValue,
} from '../../contracts/index.ts';

export type { SearchRoutingPreferenceValue };

const initialized = new WeakSet<DatabaseSync>();

const StoredPreferenceRow = z.object({
  strategy: z.string(),
  provider_order: z.string(),
});

const CORRUPT_PREFERENCE_MESSAGE =
  'Your saved web search routing preference can’t be read. Reset it to automatic to recover.';

export class SearchPreferenceError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(
    message: string,
    {
      status = 503,
      code = CORRUPT_SEARCH_PREFERENCE_CODE,
    }: { status?: number; code?: string } = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function requireAccount(account: string): string {
  if (!account || account.trim() !== account)
    throw new SearchPreferenceError('Signed-in account is missing.', {
      status: 400,
      code: 'invalid_account',
    });
  return account;
}

export function ensureSearchPreferencesTable(db: DatabaseSync): void {
  if (initialized.has(db)) return;
  db.exec(
    "CREATE TABLE IF NOT EXISTS search_routing_preferences (account TEXT PRIMARY KEY, strategy TEXT NOT NULL CHECK (strategy IN ('priority', 'blend')), provider_order TEXT NOT NULL, updated INTEGER NOT NULL DEFAULT 0)",
  );
  initialized.add(db);
}

export function readSearchPreference(
  db: DatabaseSync,
  account: string,
): SearchRoutingPreferenceValue | null {
  const key = requireAccount(account);
  ensureSearchPreferencesTable(db);
  const row: unknown = db
    .prepare('SELECT strategy, provider_order FROM search_routing_preferences WHERE account = ?')
    .get(key);
  if (row === undefined) return null;
  const parsedRow = StoredPreferenceRow.safeParse(row);
  if (!parsedRow.success) throw new SearchPreferenceError(CORRUPT_PREFERENCE_MESSAGE);
  let order: unknown;
  try {
    order = JSON.parse(parsedRow.data.provider_order);
  } catch {
    throw new SearchPreferenceError(CORRUPT_PREFERENCE_MESSAGE);
  }
  const parsed = SearchRoutingPreference.safeParse({
    strategy: parsedRow.data.strategy,
    order,
  });
  if (!parsed.success) throw new SearchPreferenceError(CORRUPT_PREFERENCE_MESSAGE);
  return parsed.data;
}

export function writeSearchPreference(
  db: DatabaseSync,
  account: string,
  preference: SearchRoutingPreferenceValue | null,
  { now = Date.now }: { now?: () => number } = {},
): SearchRoutingPreferenceValue | null {
  const key = requireAccount(account);
  ensureSearchPreferencesTable(db);
  if (preference === null) {
    db.prepare('DELETE FROM search_routing_preferences WHERE account = ?').run(key);
    return null;
  }
  const parsed = SearchRoutingPreference.safeParse(preference);
  if (!parsed.success)
    throw new SearchPreferenceError(
      'Choose priority or blend with one or both of tavily and exa.',
      { status: 400, code: 'invalid_search_preference' },
    );
  db.prepare(
    'INSERT INTO search_routing_preferences(account, strategy, provider_order, updated) VALUES(?, ?, ?, ?) ON CONFLICT(account) DO UPDATE SET strategy = excluded.strategy, provider_order = excluded.provider_order, updated = excluded.updated',
  ).run(key, parsed.data.strategy, JSON.stringify(parsed.data.order), now());
  return parsed.data;
}
