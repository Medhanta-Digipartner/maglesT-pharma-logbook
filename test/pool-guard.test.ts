import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect } from '../server/db.js';
import { guardPool, isPlainRead } from '../server/pool-guard.js';
import { TEST_DATABASE_URL } from './helpers.js';

// Fix round 5a: postgres.js 3.4.9 leaves a pooled connection's row counter standing after a query that failed part-way
// (some rows came, then an error: a statement timeout under load, a cancel, an error on row n). The next query on that
// connection got its rows after as many empty slots. Every pool of the app (connect) goes through guardPool.

const schema = `guard_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const opts = { onnotice: () => {}, connection: { search_path: schema } } as const;
const owner = postgres(TEST_DATABASE_URL, opts);
// Two rows come, then division by zero on the third.
const failing = (q: postgres.Sql | postgres.TransactionSql) => q`select 1 / (3 - g) as x from generate_series(1, 5) g`.then(() => 'no error', (e: { code?: string }) => e.code);

beforeAll(async () => {
  await owner.unsafe(`create schema ${schema}`);
  await owner.unsafe(`create table ${schema}.item (id int primary key, b text)`);
  await owner.unsafe(`insert into ${schema}.item select g, 'b' || g from generate_series(1, 3) g`);
  await owner.unsafe(`create table ${schema}.log (n int)`);
  // Slow the first time it is called (past the statement timeout), quick after: the sequence is not rolled back.
  await owner.unsafe(`create sequence ${schema}.calls`);
  await owner.unsafe(`create function ${schema}.slow_once() returns int language sql as
    $$ select case when nextval('${schema}.calls') = 1 then (select 0 from pg_sleep(3)) else 7 end $$`);
});
afterAll(async () => {
  await owner.unsafe(`drop schema ${schema} cascade`);
  await owner.end();
});

describe('guardPool (fix round 5a)', () => {
  it('the cause: on a bare postgres.js pool the read after a part-way failure gets empty slots before its rows', async () => {
    const bare = postgres(TEST_DATABASE_URL, { ...opts, max: 1 });
    try {
      expect(await failing(bare)).toBe('22012');
      const rows = await bare<{ id: number; b: string }[]>`select id, b from item order by id`;
      // If this ever fails, the library resets its counter itself (a newer version); the guard stays harmless.
      expect(rows.length).toBe(5);
      expect(rows[0]).toBeUndefined();
    } finally {
      await bare.end();
    }
  });

  it('a failed read, then reads and a write\'s returning on the same connection give the proper rows', async () => {
    const one = guardPool(postgres(TEST_DATABASE_URL, { ...opts, max: 1 }));
    try {
      expect(await failing(one)).toBe('22012');
      const rows = await one<{ id: number; b: string }[]>`select id, b from item order by id`;
      expect([...rows]).toEqual([{ id: 1, b: 'b1' }, { id: 2, b: 'b2' }, { id: 3, b: 'b3' }]);
      expect(rows.count).toBe(3);
      expect(rows.columns.map((c) => c.name)).toEqual(['id', 'b']);

      expect(await failing(one)).toBe('22012');
      const [r] = await one<{ n: number }[]>`insert into log values (41) returning n`;
      expect(r?.n).toBe(41);

      expect(await failing(one)).toBe('22012');
      expect(await one`select id, b from item where id = ${2}`.values()).toEqual([[2, 'b2']]);

      expect(await failing(one)).toBe('22012');
      const [x] = await one.unsafe('select b from item where id = $1', [3]);
      expect(x?.b).toBe('b3');

      // A multi-statement (simple) query: each of its results.
      expect(await failing(one)).toBe('22012');
      const multi = (await one.unsafe('select 1 as a; select id from item order by id')) as unknown as { length: number }[][];
      expect(multi.map((m) => m.length)).toEqual([1, 3]);
    } finally {
      await one.end();
    }
  });

  it('a reserved connection and a transaction go through the guard too', async () => {
    const one = guardPool(postgres(TEST_DATABASE_URL, { ...opts, max: 1 }));
    try {
      const reserved = await one.reserve();
      try {
        expect(await failing(reserved)).toBe('22012');
        expect((await reserved`select id from item order by id`).map((r) => r.id)).toEqual([1, 2, 3]);
      } finally {
        reserved.release();
      }
      const got = await one.begin(async (tx) => {
        await tx.savepoint(async (sp) => expect(await failing(sp)).toBe('22012')).catch(() => {});
        return [...(await tx`select id from item order by id`)].map((r) => r.id);
      });
      expect(got).toEqual([1, 2, 3]);
    } finally {
      await one.end();
    }
  });

  it('concurrency: failed reads and reads side by side on a busy pool (connect) all give their own rows', async () => {
    for (const pool of [guardPool(postgres(TEST_DATABASE_URL, { ...opts, max: 2 })), connect(TEST_DATABASE_URL, { searchPath: schema })]) {
      try {
        const ops = Array.from({ length: 240 }, (_, i) => (i % 3 === 0
          ? failing(pool).then((code) => expect(code).toBe('22012'))
          : pool<{ id: number; b: string }[]>`select id, b from item where id <= ${(i % 3) + 1} order by id`.then((rows) => {
            expect(rows.length).toBe((i % 3) + 1);
            rows.forEach((r, k) => expect(r).toEqual({ id: k + 1, b: `b${k + 1}` }));
          })));
        await Promise.all(ops);
      } finally {
        await pool.end();
      }
    }
  });

  it('a plain read that hit the statement timeout is sent once more; a write or a read in a transaction is not', async () => {
    const pool = guardPool(postgres(TEST_DATABASE_URL, { ...opts, max: 2, connection: { ...opts.connection, statement_timeout: 300 } }));
    const calls = async () => Number((await owner`select last_value from calls`)[0]!.last_value);
    try {
      expect((await pool`select slow_once() as v`)[0]).toEqual({ v: 7 });
      expect(await calls()).toBe(2);

      await owner`select setval('calls', 1, false)`;
      await expect(pool`insert into log select slow_once()`).rejects.toMatchObject({ code: '57014' });
      expect(await calls()).toBe(1);

      await owner`select setval('calls', 1, false)`;
      await expect(pool.begin((tx) => tx`select slow_once() as v`)).rejects.toMatchObject({ code: '57014' });
      expect(await calls()).toBe(1);

      // An error that would come again (division by zero) is not sent twice.
      await expect(pool`select 1 / 0 as x`).rejects.toMatchObject({ code: '22012' });
    } finally {
      await pool.end();
    }
  });

  it('round 5: every pool runs without JIT (compiling a published view took seconds for a read of milliseconds)', async () => {
    const pool = connect(TEST_DATABASE_URL, { searchPath: schema });
    try {
      expect((await pool`show jit`)[0]).toEqual({ jit: 'off' });
    } finally {
      await pool.end();
    }
  });

  it('only a plain read is sent again', () => {
    const q = (s: TemplateStringsArray, ...args: unknown[]) => ({ strings: s, args });
    expect(isPlainRead(q`select id from item where id = ${1}`)).toBe(true);
    expect(isPlainRead(q`  with a as (select 1) select * from a`)).toBe(true);
    expect(isPlainRead(q`select updated_at, deleted from item`)).toBe(true);
    expect(isPlainRead(q`insert into log values (1) returning n`)).toBe(false);
    expect(isPlainRead(q`with d as (delete from log returning n) select * from d`)).toBe(false);
    expect(isPlainRead(q`select id from item for update`)).toBe(false);
    expect(isPlainRead(q`select nextval('calls')`)).toBe(false);
    expect(isPlainRead(q`select * from item where ${q`id in (select n from log)`}`)).toBe(true);
    expect(isPlainRead(q`select * from ${q`item; delete from log`}`)).toBe(false);
  });
});
