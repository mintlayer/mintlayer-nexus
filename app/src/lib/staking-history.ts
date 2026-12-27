import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { selectedAccounts, type AccountContext } from './accounts';
import type { BlockCursor, CreatedBlock, CreatedBlocksPage } from './wallet-rpc';

const DAY = 86400;
type WindowDays = 30 | 90 | 365;
type ListPage = (account: number, limit: number, cursor?: BlockCursor) => Promise<CreatedBlocksPage>;
type ResolveTimestamp = (block: CreatedBlock) => Promise<number | null>;
export interface HistoryRefresh {
  /** Per selected account, including the head page and retries. */
  pageSize?: number;
  maxPages?: number;
  maxTimestamps?: number;
  days?: WindowDays | 'all';
  now?: number;
}
export interface HistoryQuery {
  poolId?: string;
  /** Only filters the block table. The chart and windows end on today's UTC date. */
  day?: string;
  days?: WindowDays;
  limit?: number;
  offset?: number;
  now?: number;
}
export type HistoryBlock = CreatedBlock & { account: number; timestamp: number | null };
export interface HistorySummary {
  counts: Record<WindowDays, number | null>;
  lastTimestamp: number | null;
}
export interface HistoryPage {
  blocks: HistoryBlock[];
  hasMore: boolean;
  complete: boolean;
  total: number | null;
  missingTimestamps: number;
  daily: { day: string; count: number | null }[];
  summary: HistorySummary;
  pools: (HistorySummary & { account: number; pool_id: string })[];
}

let database: DatabaseSync | undefined;
function db(): DatabaseSync {
  if (database) return database;
  const prefs = process.env.PREFS_DB_PATH ?? '/app/prefs/mintlayer_prefs.sqlite';
  const path = prefs === ':memory:' ? prefs : `${prefs}.staking-history.sqlite`;
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
    if (process.platform !== 'win32') chmodSync(path, 0o600);
  }
  const connection = new DatabaseSync(path);
  connection.exec(`
    CREATE TABLE IF NOT EXISTS snapshots (
      source INTEGER PRIMARY KEY, network TEXT NOT NULL, wallet TEXT NOT NULL, account INTEGER NOT NULL,
      revision INTEGER NOT NULL, cursor_height INTEGER, cursor_id TEXT,
      UNIQUE(network, wallet, account)
    );
    CREATE TABLE IF NOT EXISTS blocks (
      source INTEGER NOT NULL REFERENCES snapshots(source), height INTEGER NOT NULL, id TEXT NOT NULL,
      pool_id TEXT NOT NULL, timestamp INTEGER, attempts INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL,
      PRIMARY KEY(source, height, id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS missing ON blocks(source, attempts, height DESC, id DESC) WHERE timestamp IS NULL;
  `);
  database = connection;
  return connection;
}

function integer(value: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError('Invalid history parameter');
  return value;
}
function today(now = Math.floor(Date.now() / 1000)): number {
  return Math.floor(integer(now, 0, 253402300799) / DAY);
}
function dateString(day: number): string {
  return new Date(day * DAY * 1000).toISOString().slice(0, 10);
}
function parseDay(date: string): number {
  const day = Date.parse(`${date}T00:00:00Z`) / (DAY * 1000);
  if (!Number.isInteger(day) || dateString(day) !== date) throw new RangeError('Invalid UTC day');
  return day;
}

interface Snapshot {
  source: number;
  revision: number;
  cursor_height: number | null;
  cursor_id: string | null;
}
function snapshot(ctx: AccountContext, account: number) {
  return db().prepare('SELECT * FROM snapshots WHERE network=? AND wallet=? AND account=?')
    .get(ctx.network, ctx.walletId, account) as Snapshot | undefined;
}

function ingest(ctx: AccountContext, account: number, previous: Snapshot | undefined,
  after: BlockCursor | undefined, page: CreatedBlocksPage, limit: number): Snapshot {
  const head = !after || page.restarted;
  let last = head ? undefined : after;
  for (const block of page.blocks) {
    if (!block.id || !block.pool_id || !Number.isSafeInteger(block.height) || block.height < 0 ||
      (last && (block.height > last.height || (block.height === last.height && block.id >= last.id)))) {
      throw new Error('Invalid created block page');
    }
    last = block;
  }
  const next = page.next_cursor;
  if (page.blocks.length > limit || (next && (!page.blocks.length || last?.id !== next.id || last.height !== next.height))) {
    throw new Error('Invalid created block cursor');
  }

  const sql = db();
  sql.exec('BEGIN IMMEDIATE');
  try {
    if (snapshot(ctx, account)?.revision !== previous?.revision) throw new Error('History changed during refresh');
    const revision = (previous?.revision ?? 0) + 1;
    const source = previous?.source ?? Number(sql.prepare(`INSERT INTO snapshots(network,wallet,account,revision)
      VALUES (?,?,?,0)`).run(ctx.network, ctx.walletId, account).lastInsertRowid);
    // Only an exact common block links the new head to a previously scanned suffix.
    // A restart explicitly invalidates that suffix even if the first page is unchanged.
    const linked = head && !page.restarted && next && previous && sql.prepare(`SELECT 1 FROM blocks
      WHERE source=? AND height=? AND id=? AND EXISTS (
        SELECT 1 FROM blocks WHERE source=? AND (height,id) < (?,?))`)
      .get(source, next.height, next.id, source, next.height, next.id);
    const insert = sql.prepare(`INSERT INTO blocks(source,height,id,pool_id,revision) VALUES (?,?,?,?,?)
      ON CONFLICT(source,height,id) DO UPDATE SET pool_id=excluded.pool_id,revision=excluded.revision`);
    for (const b of page.blocks) insert.run(source, b.height, b.id, b.pool_id, revision);
    if (head) {
      if (linked && next) {
        sql.prepare('DELETE FROM blocks WHERE source=? AND revision<>? AND (height,id)>=(?,?)')
          .run(source, revision, next.height, next.id);
      } else {
        sql.prepare('DELETE FROM blocks WHERE source=? AND revision<>?').run(source, revision);
      }
    }
    const cursor_height = linked ? previous.cursor_height : next?.height ?? null;
    const cursor_id = linked ? previous.cursor_id : next?.id ?? null;
    sql.prepare('UPDATE snapshots SET revision=?,cursor_height=?,cursor_id=? WHERE source=?')
      .run(revision, cursor_height, cursor_id, source);
    sql.exec('COMMIT');
    return { source, revision, cursor_height, cursor_id };
  } catch (error) {
    sql.exec('ROLLBACK');
    throw error;
  }
}

function boundary(source: number, start: number): number {
  if (!start) return -1;
  const row = db().prepare('SELECT height FROM blocks WHERE source=? AND timestamp < ? ORDER BY height DESC LIMIT 1')
    .get(source, start);
  return row ? Number(row.height) : -1;
}

async function hydrate(source: number, start: number, budget: number, attempted: Set<string>, resolve: ResolveTimestamp) {
  const sql = db();
  const floor = boundary(source, start);
  const rows = sql.prepare(`SELECT height,id,pool_id FROM blocks WHERE source=? AND timestamp IS NULL
    AND height>=? ORDER BY attempts,height DESC,id DESC LIMIT ?`)
    .all(source, floor, budget) as unknown as CreatedBlock[];
  const missing = rows.filter(b => !attempted.has(b.id)).slice(0, budget - attempted.size);
  const update = sql.prepare(`UPDATE blocks SET timestamp=?, attempts=attempts+1
    WHERE source=? AND height=? AND id=? AND timestamp IS NULL`);
  for (let i = 0; i < missing.length; i += 8) {
    const chunk = missing.slice(i, i + 8);
    const times = await Promise.all(chunk.map(async block => {
      attempted.add(block.id);
      try {
        const time = await resolve(block);
        return time !== null && Number.isSafeInteger(time) && time >= 0 && time <= 253402300799 ? time : null;
      } catch { return null; }
    }));
    sql.exec('BEGIN IMMEDIATE');
    try {
      chunk.forEach((b, j) => update.run(times[j], source, b.height, b.id));
      sql.exec('COMMIT');
    } catch (error) {
      sql.exec('ROLLBACK');
      throw error;
    }
    if (floor < 0 && boundary(source, start) >= 0) break;
  }
}

/** Called under the verified wallet read lease. The RPC adapter owns invalid-cursor restart. */
export async function refreshStakingHistory(ctx: AccountContext, listPage: ListPage, resolveTimestamp: ResolveTimestamp,
  options: HistoryRefresh = {}): Promise<void> {
  const size = integer(options.pageSize ?? 100, 1, 1000);
  const pages = integer(options.maxPages ?? 2, 1, 10);
  const timestamps = integer(options.maxTimestamps ?? 32, 0, 1000);
  const start = options.days === 'all' ? 0 : (today(options.now) - integer(options.days ?? 365, 1, 365) + 1) * DAY;
  for (const { index } of selectedAccounts(ctx)) {
    let state = snapshot(ctx, index);
    let cursor: BlockCursor | undefined;
    const attempted = new Set<string>();
    for (let i = 0; i < pages; i++) {
      const page = await listPage(index, size, cursor);
      state = ingest(ctx, index, state, cursor, page, size);
      if (attempted.size < timestamps) await hydrate(state.source, start, timestamps, attempted, resolveTimestamp);
      if (page.restarted || state.cursor_height === null || state.cursor_id === null || boundary(state.source, start) >= 0) break;
      cursor = { height: state.cursor_height, id: state.cursor_id };
    }
  }
}

// The first fully covered UTC day is the day AFTER a known older block. A missing
// timestamp can still affect every day through the next known block above it.
function coveredFrom(source: number, above: number): number {
  const row = db().prepare(`SELECT timestamp FROM blocks WHERE source=? AND height>? AND timestamp IS NOT NULL
    ORDER BY height,id LIMIT 1`).get(source, above);
  return row ? Math.floor(Number(row.timestamp) / DAY) + 1 : Infinity;
}

interface Totals {
  from: number;
  lastHeight: number;
  lastTimestamp: number | null;
  missingHeight: number;
  days: Map<number, number>;
}
function totals(from: number): Totals {
  return { from, lastHeight: -1, lastTimestamp: null, missingHeight: -1, days: new Map() };
}
function summarize(data: Totals, end: number): HistorySummary {
  function count(days: WindowDays) {
    const start = end - days + 1;
    if (data.from > start) return null;
    let sum = 0;
    for (const [day, value] of data.days) if (day >= start && day <= end) sum += value;
    return sum;
  }
  return {
    counts: { 30: count(30), 90: count(90), 365: count(365) },
    lastTimestamp: data.lastHeight > data.missingHeight ? data.lastTimestamp : null,
  };
}

/** Local only. A null count means that a page or timestamp could still change it. */
export function readStakingHistory(ctx: AccountContext, query: HistoryQuery = {}): HistoryPage {
  const end = today(query.now);
  const days = integer(query.days ?? 365, 1, 365);
  const day = query.day === undefined ? undefined : parseDay(query.day);
  const limit = integer(query.limit ?? 50, 1, 1000);
  const offset = integer(query.offset ?? 0, 0);
  const sql = db();
  const all = totals(-Infinity);
  const pools: HistoryPage['pools'] = [];
  const sources: number[] = [];
  let exhausted = true;
  let missingTimestamps = 0;
  const filter = query.poolId === undefined ? '' : ' AND pool_id=?';
  const poolArgs = query.poolId === undefined ? [] : [query.poolId];
  const groups = sql.prepare(`SELECT pool_id,timestamp/${DAY} AS day,count(*) AS n,max(height) AS height,max(timestamp) AS time
    FROM blocks WHERE source=?${filter} GROUP BY pool_id,day ORDER BY pool_id`);
  for (const { index } of selectedAccounts(ctx)) {
    const state = snapshot(ctx, index);
    if (!state) {
      exhausted = false;
      all.from = Infinity;
      all.missingHeight = Infinity;
      continue;
    }
    const { source } = state;
    sources.push(source);
    const from = state.cursor_id === null ? -Infinity : coveredFrom(source, -1);
    if (state.cursor_id !== null) exhausted = false;
    all.from = Math.max(all.from, from);
    const byPool = new Map<string, Totals>();
    for (const row of groups.all(source, ...poolArgs)) {
      const id = String(row.pool_id);
      const pool = byPool.get(id) ?? totals(from);
      byPool.set(id, pool);
      if (row.day === null) {
        missingTimestamps += Number(row.n);
        pool.from = Math.max(pool.from, coveredFrom(source, Number(row.height)));
        all.from = Math.max(all.from, pool.from);
      }
      for (const data of [all, pool]) {
        if (row.day === null) {
          data.missingHeight = Math.max(data.missingHeight, Number(row.height));
        } else {
          data.days.set(Number(row.day), (data.days.get(Number(row.day)) ?? 0) + Number(row.n));
          data.lastHeight = Math.max(data.lastHeight, Number(row.height));
          data.lastTimestamp = Math.max(data.lastTimestamp ?? 0, Number(row.time));
        }
      }
    }
    if (!byPool.size && state.cursor_height !== null) {
      all.missingHeight = Math.max(all.missingHeight, state.cursor_height);
    }
    for (const [pool_id, pool] of byPool) pools.push({ account: index, pool_id, ...summarize(pool, end) });
  }
  const daily = Array.from({ length: days }, (_, i) => {
    const date = end - days + 1 + i;
    return { day: dateString(date), count: date < all.from ? null : all.days.get(date) ?? 0 };
  });
  const complete = day === undefined ? exhausted : day >= all.from;
  const where = `source IN (${sources.map(() => '?').join(',')})${filter}` +
    (day === undefined ? '' : ' AND timestamp>=? AND timestamp<?');
  const args = [...sources, ...poolArgs, ...(day === undefined ? [] : [day * DAY, (day + 1) * DAY])];
  const blocks = sql.prepare(`SELECT account,height,id,pool_id,timestamp FROM blocks JOIN snapshots USING(source)
    WHERE ${where} ORDER BY height DESC,id DESC,account LIMIT ? OFFSET ?`)
    .all(...args, limit + 1, offset) as unknown as HistoryBlock[];
  const total = complete ? Number(sql.prepare(`SELECT count(*) AS n FROM blocks WHERE ${where}`).get(...args)?.n) : null;
  return { blocks: blocks.slice(0, limit), hasMore: blocks.length > limit, complete, total,
    missingTimestamps, daily, summary: summarize(all, end), pools };
}
