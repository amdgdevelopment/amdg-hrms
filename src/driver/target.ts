// The second Postgres database that "Copy database" writes into. It is separate from the app's own driver (index.ts)
// and lives only for one action: the connection details are never saved or logged.
export interface TargetConfig { host: string; port: number; user: string; password: string; database: string; ssl: boolean }
export interface TargetDb {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  exec(sql: string): Promise<void>; // one or more statements without parameters
  close(): Promise<void>;
}
export type Connector = (config: TargetConfig) => Promise<TargetDb>;

const connectPg: Connector = async (config) => {
  const { Client } = require('pg') as typeof import('pg');
  // The parts are passed one by one (not as a connection string), so nothing in the pasted text can make the driver read local files.
  const c = new Client({
    host: config.host, port: config.port, user: config.user, password: config.password, database: config.database,
    ssl: config.ssl ? { rejectUnauthorized: false } : false, keepAlive: true, connectionTimeoutMillis: 12000, query_timeout: 180000,
  });
  c.on('error', () => {}); // the failing query reports it; the raw message is not logged
  await c.connect();
  return {
    query: async (sql, params) => ({ rows: (await c.query(sql, params)).rows }),
    exec: async (sql) => { await c.query(sql); },
    close: () => c.end(),
  };
};

let connector: Connector = connectPg;
// Tests only: stand another database in for Postgres. Nothing in a request or an environment variable can reach this.
const setConnector = (c: Connector | null) => { connector = c || connectPg; };
const connect: Connector = (config) => connector(config);

export { connect, setConnector };
