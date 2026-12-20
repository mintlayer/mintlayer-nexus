import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { getDaemonUploadFilePath, getLocalUploadsDir } from './paths';
import { saveWalletSelection, switchWallet, withWalletLifecycle } from './wallet-selection';

export interface WalletRecoveryDeps {
  walletClose(): Promise<unknown>;
  isWalletNotOpenError(error: unknown): boolean;
  recoverWallet(path: string, mnemonic: string): Promise<unknown>;
  openWallet(path: string): Promise<unknown>;
  walletInfo(): Promise<{ wallet_id: string }>;
}

/** Switch the selection, not the underlying files. The original remains
 * intact even if the daemon times out or the process exits during a scan. */
export function recoverAndSelectWallet(deps: WalletRecoveryDeps, mnemonic: string): Promise<void> {
  return withWalletLifecycle(() => recoverUnderLease(deps, mnemonic));
}

/** The management form already holds the lifecycle lease through step-up. */
export async function recoverUnderLease(deps: WalletRecoveryDeps, mnemonic: string) {
    await mkdir(getLocalUploadsDir(), { recursive: true, mode: 0o700 });
    const file = `recovered-${randomUUID()}.wallet`;
    const path = getDaemonUploadFilePath(file);
    try { await deps.walletClose(); } catch (error) {
      if (!deps.isWalletNotOpenError(error)) throw error;
    }
    await switchWallet(async () => {
      await deps.recoverWallet(path, mnemonic);
      const { wallet_id: id } = await deps.walletInfo();
      if (!id) throw new Error('Recovered wallet identity unavailable. Original wallet file preserved.');
      await deps.walletClose();
      await deps.openWallet(path);
      if ((await deps.walletInfo()).wallet_id !== id) throw new Error('Recovered wallet identity changed.');
      saveWalletSelection('recovered', { file, id });
    }, deps.walletClose, deps.isWalletNotOpenError);
}
