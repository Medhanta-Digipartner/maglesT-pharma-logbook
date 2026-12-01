import postgres from 'postgres';
import { guardPool } from './pool-guard.js';

export type Sql = postgres.Sql;
export type Tx = postgres.TransactionSql;

export interface ConnectOptions {
  // Run as the restricted application role (no UPDATE/DELETE on audit_log; LB-18).
  role?: string;
  searchPath?: string;
}

export function connect(url: string, { role, searchPath }: ConnectOptions = {}): Sql {
  // Sessions run in UTC so timestamps never depend on the server's local zone. Round 5: no JIT. The published views
  // (few rows, many lateral reads) are planned above the JIT cost limits: compiling took 2-6 s for a read that runs in
  // 20-70 ms.
  const options = [role && `-c role=${role}`, searchPath && `-c search_path=${searchPath}`].filter(Boolean).join(' ');
  // guardPool: no result carries the empty slots a failed query leaves on a pooled connection; a plain read that failed
  // for a passing reason is sent once more (fix round 5a).
  return guardPool(postgres(url, {
    connection: { TimeZone: 'UTC', jit: 'off', ...(options ? { options } : {}) },
    onnotice: () => {},
  }));
}
