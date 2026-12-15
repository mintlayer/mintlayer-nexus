import { describe, it, expect, afterEach } from 'vitest';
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
} from './paths';

const ENV_KEYS = [
  'ML_RUNTIME',
  'ML_LOCAL_DATA_DIR',
  'ML_DAEMON_DATA_DIR',
  'ML_LOCAL_UPLOADS_DIR',
  'ML_DAEMON_UPLOADS_DIR',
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

  it('resolves POSIX desktop paths when env overrides are provided', () => {
    process.env.ML_RUNTIME = 'desktop';
    process.env.ML_LOCAL_DATA_DIR = '/Users/alice/Library/Application Support/org.mintlayer.nexus/data';
    process.env.ML_DAEMON_DATA_DIR = '/Users/alice/Library/Application Support/org.mintlayer.nexus/data';
    process.env.ML_LOCAL_UPLOADS_DIR = '/Users/alice/Library/Application Support/org.mintlayer.nexus/data/uploads';

    expect(isDesktopRuntime()).toBe(true);
    expect(getLocalWalletPath()).toBe(
      '/Users/alice/Library/Application Support/org.mintlayer.nexus/data/mintlayer.wallet',
    );
    expect(getDaemonWalletPath()).toBe(
      '/Users/alice/Library/Application Support/org.mintlayer.nexus/data/mintlayer.wallet',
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
      'C:\\Users\\alice\\AppData\\Roaming\\org.mintlayer.nexus\\data\\mintlayer.wallet',
    );
    expect(getDaemonWalletPath()).toBe(
      'C:\\Users\\alice\\AppData\\Roaming\\org.mintlayer.nexus\\data\\mintlayer.wallet',
    );
    expect(getDaemonUploadedWalletPath()).toBe(
      'C:\\Users\\alice\\AppData\\Roaming\\org.mintlayer.nexus\\data\\uploads\\mintlayer.wallet',
    );
  });
});
