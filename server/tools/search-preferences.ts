import type { DatabaseSync } from 'node:sqlite';
import {
  SearchRoutingPreference,
  z,
  type SearchRoutingPreferenceValue,
} from '../../contracts/index.ts';

export type { SearchRoutingPreferenceValue };

const ACCOUNT = /^(?:owner|account:.{1,200})$/;

const StoredPreferenceRow = z.object({
  strategy: z.string(),
  provider_order: z.string(),
});

export function readSearchPreference(
  db: DatabaseSync,
  account: string,
): SearchRoutingPreferenceValue | null {
  if (!ACCOUNT.test(account)) return null;
  const tableExists =
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='search_routing_preferences'",
      )
      .get() !== undefined;
  if (!tableExists) return null;
  const row: unknown = db
    .prepare('SELECT strategy, provider_order FROM search_routing_preferences WHERE account = ?')
    .get(account);
  const parsedRow = StoredPreferenceRow.safeParse(row);
  if (!parsedRow.success) return null;
  let order: unknown;
  try {
    order = JSON.parse(parsedRow.data.provider_order);
  } catch {
    return null;
  }
  const parsed = SearchRoutingPreference.safeParse({
    strategy: parsedRow.data.strategy,
    order,
  });
  return parsed.success ? parsed.data : null;
}

export function writeSearchPreference(
  db: DatabaseSync,
  account: string,
  preference: SearchRoutingPreferenceValue | null,
  { now = Date.now }: { now?: () => number } = {},
): SearchRoutingPreferenceValue | null {
  if (!ACCOUNT.test(account)) throw new Error('Signed-in account is missing.');
  db.exec(
    "CREATE TABLE IF NOT EXISTS search_routing_preferences (account TEXT PRIMARY KEY, strategy TEXT NOT NULL CHECK (strategy IN ('priority', 'blend')), provider_order TEXT NOT NULL, updated INTEGER NOT NULL DEFAULT 0)",
  );
  if (preference === null) {
    db.prepare('DELETE FROM search_routing_preferences WHERE account = ?').run(account);
    return null;
  }
  const parsed = SearchRoutingPreference.safeParse(preference);
  if (!parsed.success)
    throw new Error('Choose priority or blend with one or both of tavily and exa.');
  db.prepare(
    'INSERT INTO search_routing_preferences(account, strategy, provider_order, updated) VALUES(?, ?, ?, ?) ON CONFLICT(account) DO UPDATE SET strategy = excluded.strategy, provider_order = excluded.provider_order, updated = excluded.updated',
  ).run(account, parsed.data.strategy, JSON.stringify(parsed.data.order), now());
  return parsed.data;
}
