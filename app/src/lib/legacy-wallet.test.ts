import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { legacyWalletFiles, reopenLegacyWallet } from './legacy-wallet';
import { selectedWallet } from './wallet-selection';

const prefs = vi.hoisted(() => new Map<string, unknown>());
vi.mock('./prefs-db', () => ({ getPref: (k: string) => prefs.get(k), setPref: (k: string, v: unknown) => prefs.set(k, v),
  deletePref: (k: string) => prefs.delete(k), withPrefsTransaction: (fn: () => void) => fn() }));
const name = 'upload-11111111-2222-3333-4444-555555555555.wallet';
let dir: string;
const probe = () => ({
  walletInfo: vi.fn().mockRejectedValueOnce(new Error('closed')).mockResolvedValue({ wallet_id: 'verified' }),
  isWalletNotOpenError: (e: unknown) => e instanceof Error && e.message === 'closed',
  openWallet: vi.fn(), walletClose: vi.fn(),
});
beforeEach(() => {
  prefs.clear(); prefs.set('wallet.origin', 'upload');
  dir = mkdtempSync(join(tmpdir(), 'nexus-legacy-'));
  vi.stubEnv('ML_RUNTIME', 'desktop'); vi.stubEnv('NETWORK', 'mainnet');
  vi.stubEnv('ML_LOCAL_UPLOADS_DIR', dir); vi.stubEnv('ML_DAEMON_UPLOADS_DIR', '/daemon');
  writeFileSync(join(dir, name), 'fixture');
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

it.each(['desktop', 'docker'])('opens a private copy once and saves the verified identity on %s', async runtime => {
  vi.stubEnv('ML_RUNTIME', runtime);
  const d = probe();
  const [file] = await legacyWalletFiles();
  await reopenLegacyWallet(d, file.token, ' pass ');
  const selected = selectedWallet();
  expect(selected.id).toBe('verified');
  expect(selected.rpc).toMatch(/^\/daemon\/recovered-.*\.wallet$/);
  expect(d.openWallet).toHaveBeenCalledWith(selected.rpc, ' pass ');
  expect(readFileSync(selected.local, 'utf8')).toBe('fixture');
  expect(statSync(selected.local).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(dir, name), 'utf8')).toBe('fixture');
  expect(await legacyWalletFiles()).toEqual([]);
  await expect(reopenLegacyWallet(probe(), file.token)).rejects.toThrow();
});

it('requires an explicit match, not an arbitrary path or the latest of multiple uploads', async () => {
  writeFileSync(join(dir, 'mintlayer.wallet'), 'second');
  writeFileSync(join(dir, 'unrelated.wallet'), 'other');
  symlinkSync(join(dir, name), join(dir, name.replace('1111', '2222')));
  expect(await legacyWalletFiles()).toHaveLength(2);
  const d = probe();
  await expect(reopenLegacyWallet(d, '../outside')).rejects.toThrow();
  expect(d.openWallet).not.toHaveBeenCalled();
});

it('rejects replaced files, stale networks and active wallets before copying', async () => {
  const [file] = await legacyWalletFiles();
  vi.stubEnv('NETWORK', 'testnet');
  await expect(reopenLegacyWallet(probe(), file.token)).rejects.toThrow();
  vi.stubEnv('NETWORK', 'mainnet');
  const active = probe(); active.walletInfo.mockReset().mockResolvedValue({ wallet_id: 'other' });
  await expect(reopenLegacyWallet(active, file.token)).rejects.toThrow('Close');
  writeFileSync(join(dir, name), 'replacement');
  await expect(reopenLegacyWallet(probe(), file.token)).rejects.toThrow();
  expect(readdirSync(dir)).toEqual([name]);
});

it.each(['wallet.mainnet.switch_pending', 'wallet.switch_pending', 'wallet.mainnet.selection_required', 'wallet.selection'])('never guesses a file with %s', async key => {
  prefs.set(key, true);
  expect(await legacyWalletFiles()).toEqual([]);
});

it('keeps the old file and offers the same candidate after an incorrect password', async () => {
  const [file] = await legacyWalletFiles();
  const d = probe(); d.openWallet.mockRejectedValueOnce(new Error('Wrong password'));
  await expect(reopenLegacyWallet(d, file.token)).rejects.toThrow('Wrong password');
  expect(await legacyWalletFiles()).toEqual([file]);
  expect(readFileSync(join(dir, name), 'utf8')).toBe('fixture');
  expect(prefs.has('wallet.mainnet.selection')).toBe(false);
});
