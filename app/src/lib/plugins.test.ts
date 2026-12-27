import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/prefs-db', () => ({
  getPref: vi.fn(),
  setPref: vi.fn(),
  deletePref: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    cpSync: vi.fn(),
    existsSync: vi.fn(),
    mkdirSync: vi.fn(),
    mkdtempSync: vi.fn(() => actual.mkdtempSync('/tmp/plugin-test-')),
    readFileSync: vi.fn(),
    readdirSync: vi.fn(),
    realpathSync: vi.fn(),
    rmSync: vi.fn(),
    statSync: vi.fn(),
    writeFileSync: vi.fn(),
  };
});

vi.mock('node:url', () => ({
  pathToFileURL: (p: string) => ({ href: `file://${p}` }),
}));

vi.mock('@/lib/tar-extract', () => ({
  extractTgzArchive: vi.fn(),
}));

vi.mock('@/lib/wallet-rpc', () => ({
  rpcCall: vi.fn(),
  walletInfo: vi.fn(),
}));

import { getPref, setPref, deletePref } from '@/lib/prefs-db';
import { rpcCall, walletInfo } from '@/lib/wallet-rpc';
import { extractTgzArchive } from '@/lib/tar-extract';
import {
  cpSync,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import {
  getInstalledPlugins,
  getEnabledPlugins,
  togglePlugin,
  installPlugin,
  uninstallPlugin,
  makePluginContext,
} from '@/lib/plugins';

const mockGetPref = vi.mocked(getPref);
const mockSetPref = vi.mocked(setPref);
const mockDeletePref = vi.mocked(deletePref);
const mockExistsSync = vi.mocked(existsSync);
const mockReadFileSync = vi.mocked(readFileSync);
const mockReaddirSync = vi.mocked(readdirSync);
const mockRealpathSync = vi.mocked(realpathSync);
const mockStatSync = vi.mocked(statSync);
const mockCpSync = vi.mocked(cpSync);
const mockExtractTgz = vi.mocked(extractTgzArchive);

const MANIFEST = {
  id: 'my-plugin',
  name: 'My Plugin',
  navLabel: 'My Plugin',
  version: '1.0.0',
  entry: 'index.js',
};

beforeEach(() => {
  vi.clearAllMocks();
});

// ── getInstalledPlugins ───────────────────────────────────────────────────────

describe('getInstalledPlugins', () => {
  it('returns empty array when no registry', () => {
    mockGetPref.mockReturnValue(null);
    expect(getInstalledPlugins()).toEqual([]);
  });

  it('returns array from registry', () => {
    mockGetPref.mockReturnValue([MANIFEST]);
    expect(getInstalledPlugins()).toEqual([MANIFEST]);
  });
});

// ── getEnabledPlugins ─────────────────────────────────────────────────────────

describe('getEnabledPlugins', () => {
  it('returns empty array when no plugins installed', () => {
    mockGetPref.mockReturnValue(null);
    expect(getEnabledPlugins()).toEqual([]);
  });

  it('returns only plugins with enabled=true', () => {
    const other = { ...MANIFEST, id: 'other-plugin' };
    mockGetPref
      .mockReturnValueOnce([MANIFEST, other]) // registry
      .mockReturnValueOnce(true)              // my-plugin enabled
      .mockReturnValueOnce(false);            // other-plugin disabled
    expect(getEnabledPlugins()).toEqual([MANIFEST]);
  });

  it('excludes plugin when enabled pref is missing', () => {
    mockGetPref
      .mockReturnValueOnce([MANIFEST]) // registry
      .mockReturnValueOnce(null);      // enabled not set
    expect(getEnabledPlugins()).toEqual([]);
  });
});

// ── togglePlugin ──────────────────────────────────────────────────────────────

describe('togglePlugin', () => {
  it('throws when plugin is not installed', () => {
    mockGetPref.mockReturnValue([]);
    expect(() => togglePlugin('unknown', true)).toThrow('not installed');
  });

  it('calls setPref with enabled=true', () => {
    mockGetPref.mockReturnValue([MANIFEST]);
    togglePlugin('my-plugin', true);
    expect(mockSetPref).toHaveBeenCalledWith('plugins.my-plugin.enabled', true);
  });

  it('calls setPref with enabled=false', () => {
    mockGetPref.mockReturnValue([MANIFEST]);
    togglePlugin('my-plugin', false);
    expect(mockSetPref).toHaveBeenCalledWith('plugins.my-plugin.enabled', false);
  });
});

// ── uninstallPlugin ───────────────────────────────────────────────────────────

describe('uninstallPlugin', () => {
  it('throws when plugin is not installed', async () => {
    mockGetPref.mockReturnValue([]);
    await expect(uninstallPlugin('unknown')).rejects.toThrow('not installed');
  });

  it('removes plugin from registry', async () => {
    const other = { ...MANIFEST, id: 'other-plugin' };
    mockGetPref.mockReturnValue([MANIFEST, other]);
    await uninstallPlugin('my-plugin');
    expect(mockSetPref).toHaveBeenCalledWith('plugins.registry', [other]);
    expect(mockDeletePref).toHaveBeenCalledWith('plugins.my-plugin.enabled');
  });

  it('tolerates rmSync failure gracefully', async () => {
    mockGetPref.mockReturnValue([MANIFEST]);
    vi.mocked(rmSync).mockImplementationOnce(() => { throw new Error('ENOENT'); });
    // should not throw
    await expect(uninstallPlugin('my-plugin')).resolves.toBeUndefined();
    expect(mockSetPref).toHaveBeenCalledWith('plugins.registry', []);
  });
});

// ── installPlugin ─────────────────────────────────────────────────────────────

function setupSuccessfulExtract() {
  mockExtractTgz.mockImplementation(() => {});
  mockRealpathSync.mockImplementation((p) => p as string);
  mockStatSync.mockReturnValue({ isDirectory: () => false } as ReturnType<typeof statSync>);
  mockCpSync.mockImplementation(() => {});
}

describe('installPlugin', () => {
  it('throws when archive extraction fails', async () => {
    mockRealpathSync.mockImplementation((p) => p as string);
    mockExtractTgz.mockImplementationOnce(() => {
      throw new Error('Failed to extract archive: invalid gzip');
    });
    await expect(installPlugin(Buffer.from('fake'))).rejects.toThrow('Failed to extract archive');
  });

  it('throws when a path escapes the extraction directory', async () => {
    mockExtractTgz.mockImplementation(() => {});
    mockReaddirSync.mockReturnValueOnce(['escaped'] as unknown as ReturnType<typeof readdirSync>);
    mockStatSync.mockReturnValueOnce({ isDirectory: () => false } as ReturnType<typeof statSync>);
    mockRealpathSync
      .mockImplementationOnce((p) => p as string) // realTmp
      .mockImplementationOnce((p) => p as string) // tmpDir itself
      .mockImplementationOnce(() => '/etc/passwd'); // escaped child
    await expect(installPlugin(Buffer.from('fake'))).rejects.toThrow(
      'Archive contains path escaping extraction directory',
    );
  });

  it('rejects archives containing a dangling symlink', async () => {
    mockExtractTgz.mockImplementation(() => {});
    mockReaddirSync.mockReturnValueOnce(['dangling-link'] as unknown as ReturnType<typeof readdirSync>);
    mockStatSync.mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    mockRealpathSync
      .mockImplementationOnce((p) => p as string) // realTmp
      .mockImplementationOnce((p) => p as string) // tmpDir itself
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });

    await expect(installPlugin(Buffer.from('fake'))).rejects.toThrow(
      'Archive contains path escaping extraction directory',
    );
  });

  it('throws when plugin.json is missing (flat layout)', async () => {
    setupSuccessfulExtract();
    mockReaddirSync.mockReturnValue([] as unknown as ReturnType<typeof readdirSync>);
    mockExistsSync.mockReturnValue(false);
    await expect(installPlugin(Buffer.from('fake'))).rejects.toThrow('plugin.json not found');
  });

  it('throws when plugin.json is invalid JSON', async () => {
    setupSuccessfulExtract();
    mockReaddirSync.mockReturnValue([] as unknown as ReturnType<typeof readdirSync>);
    mockExistsSync.mockReturnValueOnce(true); // plugin.json exists
    mockReadFileSync.mockReturnValueOnce('not-json');
    await expect(installPlugin(Buffer.from('fake'))).rejects.toThrow('Invalid plugin.json');
  });

  it('throws when plugin.json is missing required fields', async () => {
    setupSuccessfulExtract();
    mockReaddirSync.mockReturnValue([] as unknown as ReturnType<typeof readdirSync>);
    mockExistsSync.mockReturnValueOnce(true);
    mockReadFileSync.mockReturnValueOnce(JSON.stringify({ id: 'my-plugin' }));
    await expect(installPlugin(Buffer.from('fake'))).rejects.toThrow('Invalid plugin.json');
  });

  it('throws when plugin id contains uppercase', async () => {
    setupSuccessfulExtract();
    mockReaddirSync.mockReturnValue([] as unknown as ReturnType<typeof readdirSync>);
    mockExistsSync.mockReturnValueOnce(true);
    mockReadFileSync.mockReturnValueOnce(
      JSON.stringify({ ...MANIFEST, id: 'MyPlugin' }),
    );
    await expect(installPlugin(Buffer.from('fake'))).rejects.toThrow('Invalid plugin.json');
  });

  it('throws when entry file is missing', async () => {
    setupSuccessfulExtract();
    mockReaddirSync.mockReturnValue([] as unknown as ReturnType<typeof readdirSync>);
    mockExistsSync
      .mockReturnValueOnce(true)   // plugin.json
      .mockReturnValueOnce(false); // entry file missing
    mockReadFileSync.mockReturnValueOnce(JSON.stringify(MANIFEST));
    mockGetPref.mockReturnValue([]);
    await expect(installPlugin(Buffer.from('fake'))).rejects.toThrow('Entry file');
  });

  it('throws when plugin is already installed', async () => {
    setupSuccessfulExtract();
    mockReaddirSync.mockReturnValue([] as unknown as ReturnType<typeof readdirSync>);
    mockExistsSync.mockReturnValueOnce(true).mockReturnValueOnce(true);
    mockReadFileSync.mockReturnValueOnce(JSON.stringify(MANIFEST));
    mockGetPref.mockReturnValue([MANIFEST]); // already installed
    await expect(installPlugin(Buffer.from('fake'))).rejects.toThrow('already installed');
  });

  it('installs plugin successfully and updates registry', async () => {
    setupSuccessfulExtract();
    mockReaddirSync.mockReturnValue([] as unknown as ReturnType<typeof readdirSync>);
    mockExistsSync.mockReturnValueOnce(true).mockReturnValueOnce(true);
    mockReadFileSync.mockReturnValueOnce(JSON.stringify(MANIFEST));
    mockGetPref.mockReturnValue([]);

    const result = await installPlugin(Buffer.from('fake'));
    expect(result).toMatchObject({ id: 'my-plugin' });
    expect(mockCpSync).toHaveBeenCalled();
    expect(mockSetPref).toHaveBeenCalledWith('plugins.registry', [MANIFEST]);
    expect(mockSetPref).toHaveBeenCalledWith('plugins.my-plugin.enabled', false);
  });

  it('handles single-directory npm pack layout', async () => {
    setupSuccessfulExtract();
    mockReaddirSync
      .mockReturnValueOnce(['package'] as unknown as ReturnType<typeof readdirSync>) // collectExtractedPaths(tmpDir)
      .mockReturnValueOnce([] as unknown as ReturnType<typeof readdirSync>)          // collectExtractedPaths(tmpDir/package)
      .mockReturnValueOnce(['package'] as unknown as ReturnType<typeof readdirSync>); // layout detection
    mockStatSync.mockReturnValue({ isDirectory: () => true } as ReturnType<typeof statSync>);
    mockExistsSync.mockReturnValueOnce(true).mockReturnValueOnce(true);
    mockReadFileSync.mockReturnValueOnce(JSON.stringify(MANIFEST));
    mockGetPref.mockReturnValue([]);

    const result = await installPlugin(Buffer.from('fake'));
    expect(result).toMatchObject({ id: 'my-plugin' });
  });

  it('treats multi-entry directory as flat layout', async () => {
    setupSuccessfulExtract();
    // Two entries → not single-dir layout
    mockReaddirSync.mockReturnValue(['plugin.json', 'index.js'] as unknown as ReturnType<typeof readdirSync>);
    mockExistsSync.mockReturnValueOnce(true).mockReturnValueOnce(true);
    mockReadFileSync.mockReturnValueOnce(JSON.stringify(MANIFEST));
    mockGetPref.mockReturnValue([]);

    const result = await installPlugin(Buffer.from('fake'));
    expect(result).toMatchObject({ id: 'my-plugin' });
  });
});

// ── makePluginContext ─────────────────────────────────────────────────────────

describe('makePluginContext', () => {
  it('does not let a plugin allocate an address from a stale wallet tab', async () => {
    mockGetPref.mockImplementation(key => key === 'wallet.selection' ? { file: 'mintlayer.wallet', id: 'active' } : null);
    const req = new Request('http://localhost/plugins/tools/api/test', { headers: { 'X-Nexus-Wallet': 'old' } });
    const ctx = makePluginContext('tools', req);
    await expect(ctx.walletRpc('address_new')).rejects.toThrow(/wallet/i);
    expect(rpcCall).not.toHaveBeenCalled();
  });

  it('does not inject browser scope into plugin calls or infer a method grant from a wallet header', async () => {
    mockGetPref.mockImplementation(key => key === 'wallet.selection' ? { file: 'mintlayer.wallet', id: 'A' } : null);
    vi.mocked(walletInfo).mockResolvedValueOnce({ wallet_id: 'A', account_names: [null, null] });
    const ctx = makePluginContext('tools', new Request('http://localhost/plugins/tools?account=1', {
      headers: { 'X-Nexus-Wallet': 'A', 'X-Nexus-Network': 'mainnet', 'X-Nexus-Account': '1' },
    }));
    await ctx.walletRpc('account_balance');
    await ctx.walletRpc('account_balance', { account: 1 });
    await ctx.walletRpc('address_new', { account: 0 });
    for (const method of ['address_send', 'account_create', 'account_rename', 'wallet_lock_private_keys']) {
      expect(ctx.supportsWalletRpc(method)).toBe(false);
      await expect(ctx.walletRpc(method, { account: 1 })).rejects.toThrow(/not permitted/);
    }
    expect(vi.mocked(rpcCall).mock.calls).toEqual([
      ['account_balance', {}], ['account_balance', { account: 1 }], ['address_new', { account: 0 }],
    ]);
  });

  it('requires an explicit visible plugin account for wallet mutations', async () => {
    mockGetPref.mockImplementation(key => key === 'wallet.selection' ? { file: 'mintlayer.wallet', id: 'A' } : null);
    vi.mocked(walletInfo).mockResolvedValue({ wallet_id: 'A', account_names: [null, null] });
    const ctx = makePluginContext('tools', new Request('http://localhost/plugins/tools', {
      headers: { 'X-Nexus-Wallet': 'A', 'X-Nexus-Network': (process.env.NETWORK || 'mainnet').toLowerCase() },
    }));
    for (const method of ['address_new', 'staking_start', 'staking_stop']) {
      for (const account of [undefined, '1', -1, 2]) await expect(ctx.walletRpc(method, { account })).rejects.toThrow(/account/i);
    }
    expect(rpcCall).not.toHaveBeenCalled();
    await ctx.walletRpc('address_new', { account: 1 });
    expect(rpcCall).toHaveBeenCalledExactlyOnceWith('address_new', { account: 1 });
  });

  it('bundled Tools exposes only supported actions and never allocates change for disabled composition', async () => {
    const path = new URL('../../../examples/tools/index.mjs', import.meta.url).href;
    const { handler } = await import(/* @vite-ignore */ path);
    const run = (route: string, body = {}) => {
      const request = new Request(`http://localhost/plugins/tools/${route}?account=1`, {
        method: 'POST', headers: { 'X-Nexus-Account': '1' }, body: JSON.stringify(body),
      });
      return handler(request, makePluginContext('tools', request));
    };
    const page = await run('');
    expect(page.html).toContain('load-outputs');
    expect(page.html).not.toContain('doCompose');
    expect((await run('api/compose')).status).toBe(403);
    expect(rpcCall).not.toHaveBeenCalled();
    expect((await run('api/utxos')).status).toBe(400);
    vi.mocked(rpcCall).mockResolvedValueOnce([]);
    expect(await (await run('api/utxos', { account: 0 })).json()).toEqual({ ok: true, utxos: [] });
    vi.mocked(rpcCall).mockResolvedValueOnce([]);
    expect(await (await run('api/utxos', { account: 1 })).json()).toEqual({ ok: true, utxos: [] });
    expect(vi.mocked(rpcCall).mock.calls).toEqual([['account_utxos', { account: 0 }], ['account_utxos', { account: 1 }]]);
  });
  it('returns a context with required shape', () => {
    const req = new Request('http://localhost/test');
    const ctx = makePluginContext('my-plugin', req);
    expect(typeof ctx.walletRpc).toBe('function');
    expect(typeof ctx.getPref).toBe('function');
    expect(typeof ctx.setPref).toBe('function');
    expect(ctx.request).toBe(req);
  });

  it('namespaces getPref under plugins.<id>.data', () => {
    const req = new Request('http://localhost/test');
    const ctx = makePluginContext('my-plugin', req);
    ctx.getPref('my-key');
    expect(mockGetPref).toHaveBeenCalledWith('plugins.my-plugin.data.my-key');
  });

  it('namespaces setPref under plugins.<id>.data', () => {
    const req = new Request('http://localhost/test');
    const ctx = makePluginContext('my-plugin', req);
    ctx.setPref('my-key', 42);
    expect(mockSetPref).toHaveBeenCalledWith('plugins.my-plugin.data.my-key', 42);
  });

  it('returns null indexerBaseUrl when INDEXER_ENABLED is unset', () => {
    delete process.env.INDEXER_ENABLED;
    const ctx = makePluginContext('my-plugin', new Request('http://localhost'));
    expect(ctx.indexerBaseUrl).toBeNull();
  });

  it('returns INDEXER_URL when INDEXER_ENABLED=true', () => {
    process.env.INDEXER_ENABLED = 'true';
    process.env.INDEXER_URL = 'http://indexer:3000';
    const ctx = makePluginContext('my-plugin', new Request('http://localhost'));
    expect(ctx.indexerBaseUrl).toBe('http://indexer:3000');
    delete process.env.INDEXER_ENABLED;
    delete process.env.INDEXER_URL;
  });

  it('calls rpcCall when method is on the allowlist', async () => {
    vi.mocked(rpcCall).mockResolvedValueOnce({ balance: '1.0' });
    const ctx = makePluginContext('my-plugin', new Request('http://localhost'));
    const result = await ctx.walletRpc('account_balance', { account: 0 });
    expect(rpcCall).toHaveBeenCalledWith('account_balance', { account: 0 });
    expect(result).toEqual({ balance: '1.0' });
  });

  it('rejects with an error when method is not on the allowlist', async () => {
    const ctx = makePluginContext('my-plugin', new Request('http://localhost'));
    await expect(ctx.walletRpc('wallet_show_seed_phrase')).rejects.toThrow(
      'Method "wallet_show_seed_phrase" is not permitted for plugins',
    );
    expect(rpcCall).not.toHaveBeenCalled();
  });

  it('rejects arbitrary unlisted methods', async () => {
    const ctx = makePluginContext('my-plugin', new Request('http://localhost'));
    await expect(ctx.walletRpc('wallet_unlock_private_keys')).rejects.toThrow(
      'not permitted for plugins',
    );
  });
});
