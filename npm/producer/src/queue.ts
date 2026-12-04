/**
 * Durable SQLite outbox (PROTOCOL.md §10). Works with Node's built-in
 * `node:sqlite` (default) or any database exposing the same synchronous API,
 * such as `better-sqlite3`.
 */

export interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStatement;
  close(): unknown;
}

export type OutboxStatus = 'pending' | 'dead';

export interface OutboxRow {
  seq: number;
  eventId: string;
  body: string;
  status: OutboxStatus;
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: number;
}

export const OUTBOX_SCHEMA = `
CREATE TABLE IF NOT EXISTS tingping_outbox (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id        TEXT    NOT NULL UNIQUE,
  body            TEXT    NOT NULL,
  status          TEXT    NOT NULL DEFAULT 'pending',
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error      TEXT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tingping_outbox_status_seq ON tingping_outbox (status, seq);
`;

interface RawRow {
  seq: number | bigint;
  event_id: string;
  body: string;
  status: string;
  attempts: number | bigint;
  next_attempt_at: number | bigint;
  last_error: string | null;
  created_at: number | bigint;
}

const COLUMNS = 'seq, event_id, body, status, attempts, next_attempt_at, last_error, created_at';

function toRow(raw: RawRow): OutboxRow {
  return {
    seq: Number(raw.seq),
    eventId: raw.event_id,
    body: raw.body,
    status: raw.status === 'dead' ? 'dead' : 'pending',
    attempts: Number(raw.attempts),
    nextAttemptAt: Number(raw.next_attempt_at),
    lastError: raw.last_error,
    createdAt: Number(raw.created_at),
  };
}

type NodeSqliteModule = { DatabaseSync: new (path: string) => SqliteDatabase };

/** Opens a database with Node's built-in `node:sqlite` (Node ≥ 22.13). */
export function openSqlite(path: string): SqliteDatabase {
  const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const sqlite = getBuiltin?.('node:sqlite') as NodeSqliteModule | undefined;
  if (sqlite === undefined) {
    throw new Error(
      'node:sqlite is not available in this runtime (Node >= 22.13 required). ' +
        'Pass a better-sqlite3 Database through the `database` option instead.',
    );
  }
  return new sqlite.DatabaseSync(path);
}

export class OutboxQueue {
  private readonly insert: SqliteStatement;
  private readonly selectHead: SqliteStatement;
  private readonly deleteRow: SqliteStatement;
  private readonly updateRetry: SqliteStatement;
  private readonly updateDead: SqliteStatement;
  private readonly countByStatus: SqliteStatement;
  private readonly selectDead: SqliteStatement;
  private readonly selectByEvent: SqliteStatement;

  constructor(private readonly db: SqliteDatabase) {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec(OUTBOX_SCHEMA);
    this.insert = db.prepare(
      'INSERT OR IGNORE INTO tingping_outbox (event_id, body, status, attempts, next_attempt_at, created_at) VALUES (?, ?, \'pending\', 0, ?, ?)',
    );
    this.selectHead = db.prepare(
      `SELECT ${COLUMNS} FROM tingping_outbox WHERE status = 'pending' ORDER BY seq LIMIT 1`,
    );
    this.deleteRow = db.prepare('DELETE FROM tingping_outbox WHERE seq = ?');
    this.updateRetry = db.prepare(
      'UPDATE tingping_outbox SET attempts = ?, next_attempt_at = ?, last_error = ? WHERE seq = ?',
    );
    this.updateDead = db.prepare(
      'UPDATE tingping_outbox SET status = \'dead\', attempts = ?, last_error = ? WHERE seq = ?',
    );
    this.countByStatus = db.prepare('SELECT COUNT(*) AS n FROM tingping_outbox WHERE status = ?');
    this.selectDead = db.prepare(
      `SELECT ${COLUMNS} FROM tingping_outbox WHERE status = 'dead' ORDER BY seq LIMIT ?`,
    );
    this.selectByEvent = db.prepare(`SELECT ${COLUMNS} FROM tingping_outbox WHERE event_id = ?`);
  }

  /** Persists an event. Returns false when the event id is already in the outbox. */
  enqueue(eventId: string, body: string, now: number): boolean {
    const result = this.insert.run(eventId, body, now, now) as { changes?: number | bigint };
    return Number(result.changes ?? 0) > 0;
  }

  /** The oldest pending row: the only one allowed to be sent (strict FIFO). */
  head(): OutboxRow | undefined {
    const raw = this.selectHead.get() as RawRow | undefined;
    return raw === undefined ? undefined : toRow(raw);
  }

  find(eventId: string): OutboxRow | undefined {
    const raw = this.selectByEvent.get(eventId) as RawRow | undefined;
    return raw === undefined ? undefined : toRow(raw);
  }

  markSent(seq: number): void {
    this.deleteRow.run(seq);
  }

  markRetry(seq: number, attempts: number, nextAttemptAt: number, error: string): void {
    this.updateRetry.run(attempts, nextAttemptAt, error, seq);
  }

  markDead(seq: number, attempts: number, error: string): void {
    this.updateDead.run(attempts, error, seq);
  }

  /** Makes every pending row eligible immediately (e.g. after the network came back). */
  retryNow(now: number): void {
    this.db.prepare('UPDATE tingping_outbox SET next_attempt_at = ? WHERE status = \'pending\' AND next_attempt_at > ?').run(now, now);
  }

  pendingCount(): number {
    return Number((this.countByStatus.get('pending') as { n: number | bigint }).n);
  }

  deadCount(): number {
    return Number((this.countByStatus.get('dead') as { n: number | bigint }).n);
  }

  deadLetters(limit = 100): OutboxRow[] {
    return (this.selectDead.all(limit) as RawRow[]).map(toRow);
  }

  /** Moves dead letters back to the end of the queue. Returns how many. */
  requeueDead(now: number): number {
    const dead = this.deadLetters(Number.MAX_SAFE_INTEGER);
    this.db.exec('BEGIN');
    try {
      const remove = this.db.prepare('DELETE FROM tingping_outbox WHERE seq = ?');
      for (const row of dead) {
        remove.run(row.seq);
        this.insert.run(row.eventId, row.body, now, row.createdAt);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return dead.length;
  }

  /** Deletes dead letters. Returns how many. */
  purgeDead(): number {
    const result = this.db.prepare('DELETE FROM tingping_outbox WHERE status = \'dead\'').run() as { changes?: number | bigint };
    return Number(result.changes ?? 0);
  }

  close(): void {
    this.db.close();
  }
}
