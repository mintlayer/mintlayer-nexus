import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isDesktopRuntime,
  getLocalDataDir,
  getDaemonDataDir,
  getLocalUploadsDir,
  getDaemonUploadsDir,
  getLocalWalletPath,
  getDaemonWalletPath,
  getLocalUploadedWalletPath,
  getDaemonUploadedWalletPath,
  getBitcoinDiskUsageBytes,
  formatDiskBytes,
} from './paths';

const ENV_KEYS = [
  'ML_RUNTIME',
  'NETWORK',
  'ML_LOCAL_DATA_DIR',
  'ML_DAEMON_DATA_DIR',
  'ML_LOCAL_UPLOADS_DIR',
  'ML_DAEMON_UPLOADS_DIR',
  'ML_BITCOIN_DATA_DIR',
  'ML_BITCOIN_WALLET_DATA_DIR',
] as const;

afterEach(() => {
  for (const k of ENV_KEYS) {
    delete process.env[k];
  }
});

describe('paths', () => {
  it('defaults to Docker container paths when no env vars are set', () => {
    expect(isDesktopRuntime()).toBe(false);
    expect(getLocalDataDir()).toBe('/app/mintlayer-data');
    expect(getDaemonDataDir()).toBe('/home/mintlayer');
    expect(getLocalUploadsDir()).toBe('/app/uploads');
    expect(getDaemonUploadsDir()).toBe('/home/mintlayer/uploads');
    expect(getLocalWalletPath()).toBe('/app/mintlayer-data/mintlayer.wallet');
    expect(getDaemonWalletPath()).toBe('/home/mintlayer/mintlayer.wallet');
    expect(getLocalUploadedWalletPath()).toBe('/app/uploads/mintlayer.wallet');
    expect(getDaemonUploadedWalletPath()).toBe('/home/mintlayer/uploads/mintlayer.wallet');
  });

  it('isolates both desktop defaults without moving or adopting the legacy file', () => {
    process.env.ML_RUNTIME = 'desktop';
    process.env.ML_LOCAL_DATA_DIR = process.env.ML_DAEMON_DATA_DIR = '/shared';
    for (const network of ['mainnet', 'testnet']) {
      process.env.NETWORK = network;
      expect(getLocalWalletPath()).toBe(`/shared/mintlayer-${network}.wallet`);
      expect(getDaemonWalletPath()).toBe(getLocalWalletPath());
    }
  });

  it('resolves POSIX desktop paths when env overrides are provided', () => {
    process.env.ML_RUNTIME = 'desktop';
    process.env.ML_LOCAL_DATA_DIR = '/Users/alice/Library/Application Support/org.mintlayer.nexus/data';
    process.env.ML_DAEMON_DATA_DIR = '/Users/alice/Library/Application Support/org.mintlayer.nexus/data';
    process.env.ML_LOCAL_UPLOADS_DIR = '/Users/alice/Library/Application Support/org.mintlayer.nexus/data/uploads';

    expect(isDesktopRuntime()).toBe(true);
    expect(getLocalWalletPath()).toBe(
      '/Users/alice/Library/Application Support/org.mintlayer.nexus/data/mintlayer-mainnet.wallet',
    );
    expect(getDaemonWalletPath()).toBe(
      '/Users/alice/Library/Application Support/org.mintlayer.nexus/data/mintlayer-mainnet.wallet',
    );
    expect(getLocalUploadedWalletPath()).toBe(
      '/Users/alice/Library/Application Support/org.mintlayer.nexus/data/uploads/mintlayer.wallet',
    );
    expect(getDaemonUploadedWalletPath()).toBe(
      '/Users/alice/Library/Application Support/org.mintlayer.nexus/data/uploads/mintlayer.wallet',
    );
  });

  it('resolves Windows drive paths using win32 separators', () => {
    process.env.ML_RUNTIME = 'desktop';
    process.env.ML_LOCAL_DATA_DIR = 'C:\\Users\\alice\\AppData\\Roaming\\org.mintlayer.nexus\\data';
    process.env.ML_DAEMON_DATA_DIR = 'C:\\Users\\alice\\AppData\\Roaming\\org.mintlayer.nexus\\data';
    process.env.ML_LOCAL_UPLOADS_DIR = 'C:\\Users\\alice\\AppData\\Roaming\\org.mintlayer.nexus\\data\\uploads';

    expect(getLocalWalletPath()).toBe(
      'C:\\Users\\alice\\AppData\\Roaming\\org.mintlayer.nexus\\data\\mintlayer-mainnet.wallet',
    );
    expect(getDaemonWalletPath()).toBe(
      'C:\\Users\\alice\\AppData\\Roaming\\org.mintlayer.nexus\\data\\mintlayer-mainnet.wallet',
    );
    expect(getDaemonUploadedWalletPath()).toBe(
      'C:\\Users\\alice\\AppData\\Roaming\\org.mintlayer.nexus\\data\\uploads\\mintlayer.wallet',
    );
  });

  it('computes and formats downloaded Bitcoin chain disk usage', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ml-btc-disk-'));
    try {
      const btcDir = join(tmp, 'bitcoin-data');
      const bdkDir = join(tmp, 'bitcoin-wallet-data');
      mkdirSync(join(btcDir, 'blocks'), { recursive: true });
      mkdirSync(bdkDir, { recursive: true });
      process.env.ML_BITCOIN_DATA_DIR = btcDir;
      process.env.ML_BITCOIN_WALLET_DATA_DIR = bdkDir;

      // Empty or marker-only directories report 0 B
      writeFileSync(join(btcDir, '.nexus-prune-mode'), 'pruned');
      expect(getBitcoinDiskUsageBytes()).toBe(0);

      // Block data files sum accurately
      writeFileSync(join(btcDir, 'blocks', 'blk00000.dat'), Buffer.alloc(250_000));
      writeFileSync(join(bdkDir, 'wallet.sqlite'), Buffer.alloc(50_000));
      const bytes = getBitcoinDiskUsageBytes();
      expect(bytes).toBe(250_000);
      expect(formatDiskBytes(bytes)).toBe('250 KB');
      expect(formatDiskBytes(18_400_000_000)).toBe('18.4 GB');
      expect(formatDiskBytes(0)).toBe('0 B');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
