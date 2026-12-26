/**
 * A failed Db2 connection test is logged where it happens, straight to the
 * console. An ODBC error can quote the connection string back, PWD included.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspect } from 'node:util';
import { ConnectionFactory } from '@foxschema/db';
import { Db2Provider } from './db2.provider.js';

afterEach(() => vi.restoreAllMocks());

describe('Db2Provider.testConnection', () => {
  it('logs the failure without the password', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = Object.assign(
      new Error('[IBM][CLI Driver] SQL30082N  Security processing failed. DATABASE=SAMPLE;HOSTNAME=db;UID=db2inst1;PWD=Db2Secret9;'),
      { sqlcode: -30082, connStr: 'DATABASE=SAMPLE;HOSTNAME=db;UID=db2inst1;PWD=Db2Secret9;' }
    );
    vi.spyOn(ConnectionFactory, 'create').mockRejectedValue(failure);
    vi.spyOn(ConnectionFactory, 'close').mockResolvedValue(undefined as never);
    await expect(new Db2Provider().testConnection({} as never)).rejects.toThrow(/SQL30082N/);
    const out = spy.mock.calls.flat().map((a) => (typeof a === 'string' ? a : inspect(a))).join(' ');
    expect(out).toContain('SQL30082N');
    expect(out).not.toContain('Db2Secret9');
  });
});

it('reports a timestamp precision that is not the default 6', () => {
  const format = (scale?: number) => (new Db2Provider() as any).formatType({ type: 'TIMESTAMP', length: 10, scale });
  expect(format(6)).toBe('TIMESTAMP');
  expect(format(undefined)).toBe('TIMESTAMP');
  expect(format(7)).toBe('TIMESTAMP(7)');
  expect(format(0)).toBe('TIMESTAMP(0)');
});
