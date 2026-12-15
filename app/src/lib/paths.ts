import { posix, win32 } from 'node:path';

export const WALLET_FILENAME = 'mintlayer.wallet';

function joinPath(base: string, ...parts: string[]): string {
  const isWinPath = /^[A-Za-z]:/.test(base) || base.includes('\\');
  return isWinPath ? win32.join(base, ...parts) : posix.join(base, ...parts);
}

/** True when running inside the Tauri desktop supervisor rather than Docker/server mode. */
export function isDesktopRuntime(): boolean {
  return process.env.ML_RUNTIME === 'desktop';
}

/** Wallet data directory as seen by this Node process (default: Docker bind mount /app/mintlayer-data). */
export function getLocalDataDir(): string {
  return process.env.ML_LOCAL_DATA_DIR?.trim() || '/app/mintlayer-data';
}

/** Wallet data directory as seen by wallet-rpc-daemon (default: Docker mount /home/mintlayer). */
export function getDaemonDataDir(): string {
  return process.env.ML_DAEMON_DATA_DIR?.trim() || '/home/mintlayer';
}

/** Uploaded wallet directory as seen by this Node process (default: Docker mount /app/uploads). */
export function getLocalUploadsDir(): string {
  return process.env.ML_LOCAL_UPLOADS_DIR?.trim() || '/app/uploads';
}

/** Uploaded wallet directory as seen by wallet-rpc-daemon (default: <daemonDataDir>/uploads). */
export function getDaemonUploadsDir(): string {
  return process.env.ML_DAEMON_UPLOADS_DIR?.trim() || joinPath(getDaemonDataDir(), 'uploads');
}

/** Full path to mintlayer.wallet as seen by this Node process. */
export function getLocalWalletPath(): string {
  return joinPath(getLocalDataDir(), WALLET_FILENAME);
}

/** Full path to mintlayer.wallet as seen by wallet-rpc-daemon. */
export function getDaemonWalletPath(): string {
  return joinPath(getDaemonDataDir(), WALLET_FILENAME);
}

/** Full path to an uploaded wallet file `<fileName>` as seen by this Node process. */
export function getLocalUploadFilePath(fileName: string): string {
  return joinPath(getLocalUploadsDir(), fileName);
}

/** Full path to an uploaded wallet file `<fileName>` as seen by wallet-rpc-daemon. */
export function getDaemonUploadFilePath(fileName: string): string {
  return joinPath(getDaemonUploadsDir(), fileName);
}

/** Full path to an uploaded mintlayer.wallet as seen by this Node process. */
export function getLocalUploadedWalletPath(): string {
  return getLocalUploadFilePath(WALLET_FILENAME);
}

/** Full path to an uploaded mintlayer.wallet as seen by wallet-rpc-daemon. */
export function getDaemonUploadedWalletPath(): string {
  return getDaemonUploadFilePath(WALLET_FILENAME);
}
