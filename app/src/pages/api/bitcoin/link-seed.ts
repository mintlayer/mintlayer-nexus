import type { APIRoute } from 'astro';
import { json } from '@/lib/api-utils';
import {
  isBitcoinEnabled,
  createBitcoinWalletFromSeedWithRetry,
  getBitcoinStatus,
} from '@/lib/bitcoin-wallet';
import { isDesktopRuntime } from '@/lib/paths';
import { walletPreference } from '@/lib/wallet-selection';
import { requireStepUp, totpFromBody } from '@/lib/step-up';
import {
  walletShowSeedPhrase,
  walletUnlockPrivateKeys,
  walletLockPrivateKeys,
  isWalletNotOpenError,
} from '@/lib/wallet-rpc';

/**
 * POST /api/bitcoin/link-seed - derive the BTC wallet from the Mintlayer
 * wallet's own seed ("one seed, both chains") for stacks where the bitcoin
 * profile was enabled after setup (the setup flow already links at birth).
 *
 * The seed phrase is read server-side and NEVER leaves this process: it is
 * fetched from wallet-rpc, handed straight to the BTC sidecar and dropped.
 * It is not echoed in responses, not logged, and never sent to the browser.
 *
 * Key-material lifecycle endpoint: requires the session, a fresh single-use
 * TOTP code (step-up) AND the wallet password (private keys must be unlocked
 * to reveal the seed). Private keys are re-locked when this handler exits,
 * success or failure.
 */
export const POST: APIRoute = async ({ request, clientAddress }) => {
  if (!isBitcoinEnabled()) {
    return json({ ok: false, error: 'Bitcoin support is not enabled' }, 404);
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: 'Invalid request body' }, 400);
  }

  const stepUp = requireStepUp(totpFromBody(body), request, clientAddress as string | undefined);
  if (!stepUp.ok) {
    return json({ ok: false, error: stepUp.error }, stepUp.status);
  }

  const password = typeof body.password === 'string' ? body.password : '';
  if (password === '') {
    return json({ ok: false, error: 'Your Mintlayer wallet password is required' }, 400);
  }

  // Determine whether we can safely narrow the BTC sync horizon (`scanFrom`)
  // instead of requiring a genesis scan from block 0:
  //  1. Explicit user opt-in (`scan_from_now: true`): user confirmed this seed
  //     has no prior Bitcoin history and wants to track BTC from today onward.
  //  2. Newly generated Mintlayer seed (`wallet.origin === 'create'`) created
  //     within the last 48 hours (guaranteed within bitcoind's prune window).
  const nowUnix = Math.floor(Date.now() / 1000);
  let scanFrom: number | undefined;
  if (body.scan_from_now === true) {
    scanFrom = nowUnix;
  } else {
    try {
      const origin = walletPreference<string>('origin');
      const createdAt = Number(walletPreference<number | string>('created_at') ?? 0);
      if (
        origin === 'create' &&
        Number.isFinite(createdAt) &&
        createdAt > 0 &&
        createdAt <= nowUnix + 60 &&
        nowUnix - createdAt <= 48 * 3600
      ) {
        scanFrom = Math.floor(createdAt);
      }
    } catch {
      /* prefs DB unavailable in isolated unit tests — fall back to full scan */
    }
  }

  // A pruned node can't serve full historical blocks from 2009 - fail fast
  // BEFORE unlocking private keys unless `scanFrom` narrows the horizon.
  if (!scanFrom) {
    try {
      const status = await getBitcoinStatus();
      if (status.node.pruned) {
        return json(
          {
            ok: false,
            error: isDesktopRuntime()
              ? 'This Bitcoin node keeps only recent blocks (pruned mode), so it cannot scan older historical BTC transactions your seed may have. Check "This seed has no prior Bitcoin history" below to use Pruned mode from today onward, or switch to a Full Archival node (~700 GB).'
              : 'This Bitcoin node keeps only recent blocks (pruned mode), so it cannot scan the full history your seed may need. Switch to a full node (BITCOIN_PRUNE=0, BITCOIN_TXINDEX=1, then resync) and try again — or check "This seed has no prior Bitcoin history" to scan from today onward.',
          },
          409,
        );
      }
    } catch {
      // Status probe failed - the sidecar's own guard still applies later.
    }
  }

  let seed = '';
  try {
    try {
      await walletUnlockPrivateKeys(password);
    } catch (err) {
      if (/password|passphrase/i.test((err as Error).message)) {
        return json({ ok: false, error: 'Wrong wallet password' }, 403);
      }
      return json({ ok: false, error: 'Could not verify the wallet password. Lock the wallet before linking.' }, 409);
    }

    try {
      const res = await walletShowSeedPhrase();
      if (!res || !Array.isArray(res.seed_phrase) || res.seed_phrase.length === 0) {
        return json(
          { ok: false, error: 'No seed phrase available - create or recover your Mintlayer wallet first' },
          409,
        );
      }
      seed = res.seed_phrase.join(' ');
    } catch (err) {
      const msg = (err as Error).message;
      if (/lock/i.test(msg)) {
        return json({ ok: false, error: 'Could not unlock the wallet - check the password' }, 403);
      }
      if (isWalletNotOpenError(err)) {
        return json({ ok: false, error: 'Open your Mintlayer wallet first' }, 409);
      }
      throw err;
    }
  } finally {
    // Re-lock no matter which path we take - keep the unlocked window
    // as short as possible even on the failure paths.
    try {
      await walletLockPrivateKeys();
    } catch {
      return json({ ok: false, error: 'Could not confirm the wallet was locked. Check and lock your wallet before continuing. Linking stopped.' }, 503);
    }
  }

  try {
    // When scanFrom is set (brand-new Mintlayer seed or explicit "no prior BTC
    // history" opt-in), narrow the sync horizon so pruned nodes work natively;
    // otherwise omit scanFrom so the sidecar scans from block 0.
    const result = scanFrom
      ? await createBitcoinWalletFromSeedWithRetry(seed, { scanFrom })
      : await createBitcoinWalletFromSeedWithRetry(seed);
    return json(result);
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    // 502/504 pass through (parity with wallet.ts): the link mutates state
    // and may have SUCCEEDED after the client gave up - flattening to 400
    // invites a retry that 409s and burns a second TOTP.
    return json(
      { ok: false, error: (err as Error).message },
      status === 503 ? 503 : status === 504 ? 504 : status === 409 ? 409 : status === 502 ? 502 : 400,
    );
  }
};
