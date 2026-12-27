import { expect, it, vi } from 'vitest';
import { poolAlias, savePoolAlias } from './pool-alias';
import { accountContext } from './accounts';
const data = vi.hoisted(() => new Map());
vi.mock('./prefs-db', () => ({ getStringPref: (k: string) => data.get(k) ?? '', setPref: (k: string, v: string) => data.set(k,v), deletePref: (k: string) => data.delete(k) }));
const context = accountContext({ wallet_id: 'w', account_names: [null, null] }, 'mainnet', new URLSearchParams());
it('keeps pool labels local to the wallet and network, across roles', () => {
  savePoolAlias(context, 'pool', ' My pool ');
  expect(poolAlias({ ...context, scope: 1 }, 'pool')).toBe('My pool');
  expect(poolAlias({ ...context, walletId: 'b' }, 'pool')).toBe('');
  expect(poolAlias({ ...context, network: 'testnet' }, 'pool')).toBe('');
  expect(() => savePoolAlias(context, 'pool', 'a'.repeat(65))).toThrow();
  expect(() => savePoolAlias(context, 'pool', 'x\u202ey')).toThrow();
  savePoolAlias(context, 'pool', '');
  expect(poolAlias(context, 'pool')).toBe('');
});
