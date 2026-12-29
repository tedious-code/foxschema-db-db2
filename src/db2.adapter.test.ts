/**
 * Fox Schema (@foxschema/db-db2)
 * Copyright 2024-2026 Huy Phan <huyplb@gmail.com>
 * SPDX-License-Identifier: Apache-2.0
 *
 * Releasing a Db2 connection with a transaction open (P0-9).
 *
 * ibm_db's beginTransaction turns autocommit off and sets
 * `db.conn.inTransaction`. On a pooled connection, close() fires the rollback
 * without waiting for it and puts the connection back at once, so the next
 * borrower's statements can reach the connection before the rollback does.
 * On a raw connection, close() is SQLDisconnect, which Db2 CLI refuses while
 * a manual-commit transaction is open (SQLSTATE 25000): the connection, its
 * transaction and its locks stay. The adapter rolls back and waits first.
 */
import { ReadBudget } from '@foxschema/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db2Adapter } from './db2.adapter.js';

type Cb = (err: Error | null, value?: unknown) => void;

function fakeDb(log: string[]) {
  const db = {
    conn: { inTransaction: false },
    query: vi.fn((sql: string, _p: unknown[], cb: Cb) => { log.push(`query ${sql}`); cb(null, []); }),
    beginTransaction: vi.fn((cb: Cb) => { db.conn.inTransaction = true; log.push('begin'); cb(null); }),
    commitTransaction: vi.fn((cb: Cb) => { db.conn.inTransaction = false; log.push('commit'); cb(null); }),
    rollbackTransaction: vi.fn((cb: Cb) => {
      db.conn.inTransaction = false;
      // Asynchronous, like the native call: close must wait for it.
      setTimeout(() => { log.push('rollback'); cb(null); }, 5);
    }),
    close: vi.fn((cb: Cb) => { log.push('close'); cb(null); }),
  };
  return db;
}

function stubDriver(db: ReturnType<typeof fakeDb>) {
  class Pool {
    open = vi.fn((_cs: string, cb: Cb) => cb(null, db));
  }
  const open = vi.fn((_cs: string, cb: Cb) => cb(null, db));
  vi.spyOn(db2Adapter as never as { load: () => unknown }, 'load').mockReturnValue({ Pool, open });
  return { open };
}

let n = 0;
const cs = () => `DATABASE=DEMO;HOSTNAME=h;PORT=50000;UID=u;PWD=p;STAMP=${Date.now()}-${n++};`;
const state = (c: unknown) => (db2Adapter as never as { transactionState(c: unknown): string }).transactionState(c);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('db2 adapter · release with a transaction open', () => {
  it('rolls back, and waits for it, before handing a pooled connection back', async () => {
    const log: string[] = [];
    const db = fakeDb(log);
    stubDriver(db);
    const c = await db2Adapter.acquire(cs(), {} as never, true);
    await db2Adapter.beginTransaction(c);
    await db2Adapter.query(c, 'UPDATE T SET A = 1', []);
    await db2Adapter.release(c);
    expect(log).toEqual(['begin', 'query UPDATE T SET A = 1', 'rollback', 'close']);
  });

  it('pooled: false opens a raw connection, and rolls back before closing it', async () => {
    const log: string[] = [];
    const db = fakeDb(log);
    const { open } = stubDriver(db);
    const c = await db2Adapter.acquire(cs(), {} as never, false);
    expect(open).toHaveBeenCalledTimes(1);
    await db2Adapter.beginTransaction(c);
    await db2Adapter.release(c);
    expect(log).toEqual(['begin', 'rollback', 'close']);
  });

  it('closes a connection with no transaction open without a rollback', async () => {
    const log: string[] = [];
    const db = fakeDb(log);
    stubDriver(db);
    const c = await db2Adapter.acquire(cs(), {} as never, true);
    await db2Adapter.beginTransaction(c);
    await db2Adapter.commitTransaction(c);
    await db2Adapter.release(c);
    expect(log).toEqual(['begin', 'commit', 'close']);
  });

  it('still closes when the rollback fails', async () => {
    const log: string[] = [];
    const db = fakeDb(log);
    db.rollbackTransaction.mockImplementation((cb: Cb) => cb(new Error('SQL30081N communication error')));
    stubDriver(db);
    const c = await db2Adapter.acquire(cs(), {} as never, false);
    await db2Adapter.beginTransaction(c);
    await db2Adapter.release(c);
    expect(log).toEqual(['begin', 'close']);
  });

  it('reports the transaction state ibm_db tracks', async () => {
    const db = fakeDb([]);
    stubDriver(db);
    const c = await db2Adapter.acquire(cs(), {} as never, false);
    expect(state(c)).toBe('idle');
    await db2Adapter.beginTransaction(c);
    expect(state(c)).toBe('open');
    await db2Adapter.rollbackTransaction(c);
    expect(state(c)).toBe('idle');
    expect(state({})).toBe('unknown');
    await db2Adapter.release(c);
  });
});

describe('rows of a join with two columns of one name', () => {
  const cursor = (rows: unknown[][]) => ({
    getColumnNamesSync: () => ['ID', 'ID'],
    fetchN: vi.fn(async (count: number, _options: unknown) => rows.splice(0, count)),
    close: vi.fn(async () => undefined),
    getAffectedRowsSync: () => 0,
  });
  const read = (result: ReturnType<typeof cursor>, maxRows?: number) =>
    db2Adapter.queryPositional({ queryResult: (_sql: string, _params: unknown[], cb: Cb) => cb(null, result) } as never, 'SELECT a.id, b.id FROM a, b', [], maxRows);

  it('keeps both, in order', async () => {
    const result = cursor([[1, 2], [3, 4]]);
    expect(await read(result)).toEqual({ columns: ['ID', 'ID'], rows: [[1, 2], [3, 4]] });
    expect(result.fetchN.mock.calls[0]![1]).toEqual({ fetchMode: 3 });
    expect(result.close).toHaveBeenCalled();
  });

  it('stops at the size limit, fetching fewer rows at a time, and closes the cursor', async () => {
    const result = cursor(Array.from({ length: 5000 }, (_, i) => [i, 'x'.repeat(100)]));
    const budget = new ReadBudget(124 * 150);
    const all = await db2Adapter.queryPositional(
      { queryResult: (_sql: string, _params: unknown[], cb: Cb) => cb(null, result) } as never, 'SELECT id, v FROM a', [], undefined, budget
    );
    expect(all.rows).toHaveLength(150);
    expect(budget.cut).toBe(true);
    expect(result.fetchN).toHaveBeenCalledTimes(2);
    expect(result.close).toHaveBeenCalledTimes(1);
  });

  it('stops at maxRows, and closes the cursor when a fetch fails', async () => {
    expect((await read(cursor(Array.from({ length: 5000 }, (_, i) => [i, i])), 1500)).rows).toHaveLength(1500);
    const broken = cursor([]);
    broken.fetchN.mockRejectedValue(new Error('SQL0420N'));
    await expect(read(broken)).rejects.toThrow('SQL0420N');
    expect(broken.close).toHaveBeenCalled();
  });
});
