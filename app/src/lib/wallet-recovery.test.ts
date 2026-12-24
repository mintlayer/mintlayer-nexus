import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { recoverAndSelectWallet } from './wallet-recovery';
import { confirmOpenedWallet, selectionMatchesForm, withActiveWallet, setupDefaultWallet, openUploadedWallet, resumePreviousSelection, walletPassword, saveWalletSelection, switchWallet, selectedWallet, verifySelectedWallet, withWalletLifecycle } from './wallet-selection';

const prefs = vi.hoisted(() => new Map<string, unknown>());
vi.mock('./prefs-db', () => ({ getPref: (key: string) => prefs.get(key), setPref: (key: string, value: unknown) => prefs.set(key, value),
  deletePref: (key: string) => prefs.delete(key), withPrefsTransaction: (fn: () => void) => fn() }));
vi.mock('node:fs/promises', () => ({ mkdir: vi.fn() }));
const file = 'upload-11111111-2222-3333-4444-555555555555.wallet';
const deps = () => ({
  walletClose: vi.fn().mockResolvedValue(undefined), isWalletNotOpenError: () => false,
  recoverWallet: vi.fn(), openWallet: vi.fn(), walletInfo: vi.fn().mockResolvedValue({ wallet_id: 'new' }),
});
beforeEach(() => {
  prefs.clear();
  vi.stubEnv('ML_LOCAL_UPLOADS_DIR', '/local');
  vi.stubEnv('ML_DAEMON_UPLOADS_DIR', '/daemon');
  saveWalletSelection('upload', { file, id: 'old' });
});
afterEach(() => { vi.unstubAllEnvs(); });

it('resolves both mounts from a server-owned name and rejects mismatched identity', async () => {
  expect(selectedWallet()).toEqual({ local: `/local/${file}`, rpc: `/daemon/${file}`, id: 'old' });
  await expect(verifySelectedWallet('old', deps().walletInfo)).rejects.toThrow('does not match');
  prefs.set('wallet.selection', { file: '../other', id: 'old' });
  expect(() => selectedWallet()).toThrow('Invalid');
  prefs.delete('wallet.selection');
  expect(() => selectedWallet()).toThrow('original wallet backup');
});
it('selects only after verified reopen and never replaces an existing wallet', async () => {
  const d = deps();
  await recoverAndSelectWallet(d, 'test');
  expect(selectedWallet().rpc).toMatch(/^\/daemon\/recovered-.*\.wallet$/);
  expect(d.openWallet).toHaveBeenCalledWith(selectedWallet().rpc);
  expect(selectedWallet().id).toBe('new');
  expect(d.walletInfo).toHaveBeenCalledTimes(2);
});
it.each(['passphrase', 'wallet_encryption_key'] as const)('round-trips whitespace in %s', field => {
  const form = new FormData();
  form.set(field, '  fixture  ');
  expect(walletPassword(form, field)).toBe('  fixture  ');
  form.set(field, '');
  expect(walletPassword(form, field)).toBeUndefined();
});

it('blocks other wallet writes when selection is unresolved or mismatched and holds the lease through submission', async () => {
  const run = vi.fn(async () => {
    await expect(withWalletLifecycle(async () => {})).rejects.toThrow('in progress');
    return new Response('ok');
  });
  const info = vi.fn(async () => ({ wallet_id: 'old' }));
  prefs.set('wallet.switch_pending', true);
  expect((await withActiveWallet(info, run)).status).toBe(409);
  prefs.clear();
  saveWalletSelection('upload', { file, id: 'different' });
  expect((await withActiveWallet(info, run)).status).toBe(409);
  expect(run).not.toHaveBeenCalled();
  saveWalletSelection('upload', { file, id: 'old' });
  expect((await withActiveWallet(info, run)).status).toBe(200);
  expect(run).toHaveBeenCalledOnce();
});

it('remembers the identity of default files and rejects a different daemon wallet', async () => {
  const d = deps();
  d.isWalletNotOpenError = () => true;
  d.walletInfo.mockRejectedValueOnce(new Error('closed'));
  await setupDefaultWallet(d, 'create', async () => 'new wallet');
  expect(selectedWallet().id).toBe('new');
  const run = vi.fn(async () => new Response());
  expect((await withActiveWallet(async () => ({ wallet_id: 'other' }), run)).status).toBe(409);
  expect(run).not.toHaveBeenCalled();
});

it('adopts a legacy Docker seed import only after opening the known default', async () => {
  prefs.clear();
  prefs.set('wallet.origin', 'import');
  const legacy = selectedWallet();
  expect(legacy.id).toBeNull();
  expect(legacy.rpc).toMatch(/mintlayer\.wallet$/);
  await confirmOpenedWallet(legacy.id, deps().walletInfo);
  expect(selectedWallet().id).toBe('new');
  prefs.delete('wallet.selection');
  expect(() => selectedWallet()).toThrow('Missing wallet selection');
});

it('retains a successful default open through a slow initial identity probe', async () => {
  prefs.clear();
  const info = vi.fn(async (options?: { timeoutMs?: number }) => {
    if (options?.timeoutMs !== 0) throw new Error('ordinary RPC deadline');
    return { wallet_id: 'verified' };
  });
  await confirmOpenedWallet(null, info);
  expect(selectedWallet().id).toBe('verified');
});

it.each(['create', 'upload', 'import', 'open_with_password'])('rejects stale %s network or selection before any side effects', action => {
  vi.stubEnv('NETWORK', 'mainnet');
  const form = new FormData();
  form.set('action', action);
  form.set('network', 'mainnet');
  form.set('wallet_id', 'old');
  expect(selectionMatchesForm(form)).toBe(true);
  vi.stubEnv('NETWORK', 'testnet');
  expect(selectionMatchesForm(form)).toBe(false);
  vi.stubEnv('NETWORK', 'mainnet');
  saveWalletSelection('upload', { file, id: 'B' });
  expect(selectionMatchesForm(form)).toBe(false);
});

it('never falls back to default after losing a recovered file selection', async () => {
  await recoverAndSelectWallet(deps(), 'fixture');
  prefs.delete('wallet.selection');
  expect(() => selectedWallet()).toThrow(/selection|identity/i);
});

it('retains the unresolved marker through another failed setup', async () => {
  prefs.set('wallet.switch_pending', true);
  const d = deps();
  d.isWalletNotOpenError = () => true;
  d.walletInfo.mockRejectedValue(new Error('closed'));
  await expect(setupDefaultWallet(d, 'import', async () => { throw new Error('failed'); })).rejects.toThrow();
  expect(() => selectedWallet()).toThrow('unconfirmed');
  d.openWallet.mockRejectedValueOnce(new Error('failed'));
  await expect(openUploadedWallet(d, async () => file)).rejects.toThrow();
  expect(() => selectedWallet()).toThrow('unconfirmed');
});

it('never stages an upload before verifying the daemon is closed', async () => {
  const stage = vi.fn();
  await expect(openUploadedWallet(deps(), stage)).rejects.toThrow('Close the current wallet');
  expect(stage).not.toHaveBeenCalled();
});

it('waits for a long catch-up scan without a second open or a timed-out close', async () => {
  const d = deps();
  d.isWalletNotOpenError = () => true;
  d.walletInfo.mockRejectedValueOnce(new Error('closed')).mockImplementation(async (opts?: { timeoutMs?: number }) => {
    if (opts?.timeoutMs !== 0) throw new Error('scan');
    return { wallet_id: 'synced' };
  });
  await openUploadedWallet({ ...d, isTimeout: e => (e as Error).message === 'scan' }, async () => file);
  expect(selectedWallet().id).toBe('synced');
  expect(d.openWallet).toHaveBeenCalledOnce();
  expect(d.walletClose).not.toHaveBeenCalled();
});

it('verifies a slow upload without reopening or closing it', async () => {
  const d = deps();
  d.isWalletNotOpenError = () => true;
  d.walletInfo.mockRejectedValueOnce(new Error('closed')).mockRejectedValueOnce(new Error('scan'));
  await openUploadedWallet({ ...d, isTimeout: e => (e as Error).message === 'scan' }, async () => file);
  expect(d.openWallet).toHaveBeenCalledOnce();
  expect(d.walletClose).not.toHaveBeenCalled();
  expect(selectedWallet().id).toBe('new');
});

it('preserves the backup result but blocks the previous selection if persistence fails', async () => {
  const d = deps();
  d.isWalletNotOpenError = () => true;
  d.walletInfo.mockRejectedValueOnce(new Error('closed'));
  const db = await import('./prefs-db');
  const txn = vi.spyOn(db, 'withPrefsTransaction').mockImplementationOnce(() => { throw new Error('disk full'); });
  try {
    const result = await setupDefaultWallet(d, 'create', async () => 'backup fixture', 123);
    expect(result).toEqual({ value: 'backup fixture', saved: false });
    expect(() => selectedWallet()).toThrow('unconfirmed');
    await expect(resumePreviousSelection({ ...d, isWalletNotOpenError: () => false })).rejects.toThrow('Close the current wallet');
    d.walletInfo.mockRejectedValueOnce(new Error('closed'));
    await resumePreviousSelection(d);
    expect(selectedWallet().id).toBe('old');
  } finally { txn.mockRestore(); }
});

it('keeps desktop wallet selections independent across networks', () => {
  prefs.clear();
  vi.stubEnv('ML_RUNTIME', 'desktop');
  vi.stubEnv('NETWORK', 'mainnet');
  saveWalletSelection('upload', { file, id: 'main' });
  vi.stubEnv('NETWORK', 'testnet');
  expect(selectedWallet().id).toBeNull();
  saveWalletSelection('import', { file: file.replace('upload', 'recovered'), id: 'test' });
  vi.stubEnv('NETWORK', 'mainnet');
  expect(selectedWallet().id).toBe('main');
});

it('blocks default-file exports after an inconclusive upload cleanup', async () => {
  prefs.clear();
  await expect(switchWallet(async () => { throw new Error('lookup timeout'); },
    async () => { throw new Error('close timeout'); }, () => false)).rejects.toThrow('switch incomplete');
  expect(() => selectedWallet()).toThrow('unconfirmed');
  saveWalletSelection('upload', { file, id: 'verified' });
  expect(selectedWallet().id).toBe('verified');
});

it('closes the unverified recovery on a first identity timeout', async () => {
  const d = deps();
  d.walletInfo.mockRejectedValueOnce(new Error('timeout'));
  await expect(recoverAndSelectWallet(d, 'test')).rejects.toThrow('timeout');
  expect(d.walletClose).toHaveBeenCalledTimes(2);
  expect(selectedWallet().id).toBe('old');
});

it.each(['walletClose', 'recoverWallet', 'openWallet'] as const)('keeps the previous selection on %s failure', async key => {
  const d = deps();
  d[key].mockRejectedValueOnce(new Error('interrupted'));
  await expect(recoverAndSelectWallet(d, 'test')).rejects.toThrow('interrupted');
  expect(selectedWallet().id).toBe('old');
});
it('requires a clean close after recovery', async () => {
  const d = deps();
  d.walletClose.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('close failed'));
  await expect(recoverAndSelectWallet(d, 'test')).rejects.toThrow('close failed');
  expect(d.openWallet).not.toHaveBeenCalled();
  expect(selectedWallet().id).toBe('old');
});
it('rejects overlapping lifecycle operations and releases the guard on failure', async () => {
  const d = deps();
  await expect(withWalletLifecycle(() => recoverAndSelectWallet(d, 'test'))).rejects.toThrow('in progress');
  expect(d.walletClose).not.toHaveBeenCalled();
  await expect(withWalletLifecycle(async () => true)).resolves.toBe(true);
});
it('allows an already closed wallet and refuses an identity change', async () => {
  const d = deps();
  d.isWalletNotOpenError = () => true;
  d.walletClose.mockRejectedValueOnce(new Error('not open'));
  d.walletInfo.mockResolvedValueOnce({ wallet_id: 'different' });
  await expect(recoverAndSelectWallet(d, 'test')).rejects.toThrow('identity changed');
  expect(selectedWallet().id).toBe('old');
});
