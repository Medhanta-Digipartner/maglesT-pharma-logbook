import type postgres from 'postgres';

// Fix round 5a: every pool the app opens (connect: its own database and each link to another product) goes through
// guardPool, so a read never depends on what an earlier failed query left on a pooled connection.
//
// postgres.js 3.4.9 keeps a row counter per connection and resets it only when a query completes. A query that fails
// after some rows came (a statement timeout under load, a cancel, an error on row n) leaves it standing, and the next
// query on that connection, whichever request sends it, gets its rows after as many empty slots ("Cannot read
// properties of undefined (reading 'b')"). The library has no way to take one pooled connection out of the pool; the
// connection's next completed query resets the counter, and a connection that is cut (reset, shut down) is dropped
// and reopened by the library itself. So the guard:
//   1. drops empty slots from every result, in place (the result keeps count, columns, command), so the empty slots
//      a failed query left never reach a caller, reads and `returning` rows of writes alike;
//   2. retries a read once on a fresh query when it failed for a passing reason (statement timeout, a connection cut
//      or shut down, serialization failure, deadlock). Only pooled reads: never a write, never inside a transaction or
//      on a reserved connection (the transaction is aborted, the caller decides), never a cancelled, cursor, forEach
//      or describe query.
// It relies on postgres.js's Query keeping its own resolve/reject (true for 3.4.x); when they are not there the guard
// passes the query through unchanged.

type Raw = postgres.Sql<Record<string, unknown>>;

interface QueryLike {
  tagged: boolean;
  strings: readonly string[];
  args: unknown[];
  options: Record<string, unknown>;
  resolve: (x: unknown) => void;
  reject: (e: unknown) => void;
  isRaw?: unknown;
  active?: boolean;
  cancelled?: unknown;
  cursorFn?: unknown;
  forEachFn?: unknown;
  onlyDescribe?: unknown;
  streaming?: unknown;
}

const own = (x: object, k: string) => Object.prototype.hasOwnProperty.call(x, k);

const isQuery = (x: unknown): x is QueryLike =>
  !!x && typeof x === 'object' && own(x, 'resolve') && own(x, 'reject') && typeof (x as QueryLike).resolve === 'function'
  && typeof (x as QueryLike).reject === 'function' && Array.isArray((x as QueryLike).strings) && Array.isArray((x as QueryLike).args);

function compact(rows: unknown[]): void {
  let j = 0;
  for (let i = 0; i < rows.length; i++) {
    if (i in rows && rows[i] !== undefined) {
      if (j !== i) rows[j] = rows[i];
      j++;
    }
  }
  if (j !== rows.length) rows.length = j;
}

/** Drops empty row slots in place; a multi-statement result (an array of results) has each of its results compacted. */
export function dropEmptySlots<T>(x: T): T {
  if (!Array.isArray(x)) return x;
  if (x.length && x.every((r) => Array.isArray(r) && 'command' in r)) for (const r of x as unknown[][]) compact(r);
  else compact(x);
  return x;
}

// Postgres codes of a passing failure: statement timeout / cancel by the server (57014), shut down or restarting
// (57P01-57P03), connection exception (class 08), serialization failure (40001), deadlock (40P01); and the client's
// codes for a connection that was cut. A host that cannot be reached (connect timeout, refused) is not retried: the
// caller shows the link as off instead of waiting twice.
const PASSING = new Set(['57014', '57P01', '57P02', '57P03', '08000', '08003', '08006', '40001', '40P01',
  'CONNECTION_CLOSED', 'CONNECTION_DESTROYED', 'ECONNRESET', 'EPIPE']);

const READ = /^\s*\(?\s*(select|with|values|table|show)\b/i;
const WRITES = /\b(insert|update|delete|merge|truncate|copy|call|do|lock|notify|listen|refresh|nextval|setval|set_config|pg_notify|pg_advisory\w*|pg_try_advisory\w*|pg_terminate_backend|pg_cancel_backend|for\s+(no\s+key\s+)?update|for\s+(key\s+)?share)\b/i;

function textOf(q: { strings?: unknown; args?: unknown }, depth = 0): string {
  const strings = Array.isArray(q.strings) ? q.strings.join(' ') : '';
  if (depth > 8 || !Array.isArray(q.args)) return strings;
  // Fragments (sql`...` inside sql`...`) carry their own text.
  return [strings, ...q.args.filter((a): a is object => !!a && typeof a === 'object' && Array.isArray((a as { strings?: unknown }).strings))
    .map((a) => textOf(a as { strings?: unknown; args?: unknown }, depth + 1))].join(' ');
}

/** A read that is safe to send again: a select (or with/values/table/show) with nothing in it that changes data. */
export function isPlainRead(q: { strings?: unknown; args?: unknown }): boolean {
  const text = textOf(q);
  return READ.test(text) && !WRITES.test(text);
}

const codeOf = (e: unknown) => (e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : '');

function guardQuery(q: QueryLike, pool: Raw | null): void {
  const resolve = q.resolve;
  const reject = q.reject;
  q.resolve = (x) => resolve(dropEmptySlots(x));
  if (!pool) return;
  let retried = false;
  q.reject = (e) => {
    if (retried || q.cancelled || q.cursorFn || q.forEachFn || q.onlyDescribe || q.streaming || !PASSING.has(codeOf(e)) || !isPlainRead(q)) {
      reject(e);
      return;
    }
    retried = true;
    q.active = false;
    let again: unknown;
    try {
      again = q.tagged
        ? Reflect.apply(pool, undefined, [q.strings, ...q.args])
        : pool.unsafe(q.strings[0] ?? '', q.args as postgres.ParameterOrJSON<never>[], q.options);
    } catch {
      reject(e);
      return;
    }
    if (!isQuery(again)) {
      reject(e);
      return;
    }
    Object.assign(again.options, q.options);
    if (q.isRaw) again.isRaw = q.isRaw;
    guardQuery(again, null);
    (again as unknown as PromiseLike<unknown>).then(resolve, reject);
  };
}

const withGuardedCallback = (args: unknown[], wrapTx: (tx: Raw) => Raw) =>
  args.map((a) => (typeof a === 'function' ? (tx: Raw) => (a as (tx: Raw) => unknown)(wrapTx(tx)) : a));

function wrap(sql: Raw, pooled: boolean): Raw {
  const pool = pooled ? sql : null;
  const guard = <T>(x: T): T => {
    if (isQuery(x)) guardQuery(x, pool);
    return x;
  };
  const inner = (tx: Raw) => wrap(tx, false);
  return new Proxy(sql, {
    apply: (target, thisArg, args) => guard(Reflect.apply(target, thisArg, args)),
    get: (target, prop, receiver) => {
      const v = Reflect.get(target, prop, receiver) as unknown;
      if (typeof v !== 'function') return v;
      const f = v as (...a: unknown[]) => unknown;
      switch (prop) {
        case 'unsafe':
        case 'file':
          return (...a: unknown[]) => guard(f(...a));
        case 'begin':
        case 'savepoint':
          return (...a: unknown[]) => f(...withGuardedCallback(a, inner));
        case 'reserve':
          return async (...a: unknown[]) => inner((await f(...a)) as Raw);
        default:
          return v;
      }
    },
  });
}

/** The pool, with every result's empty slots dropped and passing failures of plain reads retried once. */
export function guardPool<T extends postgres.Sql<any>>(sql: T): T { // eslint-disable-line @typescript-eslint/no-explicit-any
  return wrap(sql as unknown as Raw, true) as unknown as T;
}
