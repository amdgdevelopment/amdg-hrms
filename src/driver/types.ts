// What both database drivers offer. The app's SQL is written for SQLite; Postgres gets a translation.
export type SqlParam = string | number | bigint | null | undefined | Uint8Array;

export interface RunResult { changes: number | bigint; lastInsertRowid?: number | bigint }

export interface Driver {
  dialect: 'sqlite' | 'pg';
  exec(sql: string): void;
  // The row type is named by the caller, who wrote the query.
  get<T>(sql: string, ...params: SqlParam[]): T | undefined;
  all<T>(sql: string, ...params: SqlParam[]): T[];
  run(sql: string, ...params: SqlParam[]): RunResult;
  tx<T>(fn: () => T): T;
  lockTx(): void;
}

// Messages between the main thread and the Postgres worker (see pgworker).
export interface WorkerData { url?: string; dir?: string }
// "schema" is the scope the call is for. "tx" marks a statement inside the transaction opened by "begin".
export type WorkerCall = { schema: string } & (
  | { op: 'exec'; sql: string; tx: boolean }
  | { op: 'query'; sql: string; params: SqlParam[]; tx: boolean }
  | { op: 'provision'; sql: string }
  | { op: 'begin' | 'commit' | 'rollback' }
  | { op: 'idlePath' });
export type WorkerRequest = { id: number } & WorkerCall; // the reply carries the same id
export interface WorkerResult { rows: unknown[]; rowCount: number | null }
export interface DbError { message: string; code?: string; detail?: string }
export type WorkerReply = { id: number } & (({ ok: true } & WorkerResult) | { ok: false; error: DbError });
