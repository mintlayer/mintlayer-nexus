import { useEffect, useState } from 'react';
import type { PendingDeposit } from '@/pages/api/bridge/submission';

type Details = Pick<PendingDeposit, 'direction' | 'asset' | 'amount' | 'receiver'>;

async function request(body?: Record<string, unknown>) {
  const res = await fetch('/api/bridge/submission', {
    method: body ? 'POST' : 'GET', cache: 'no-store', signal: AbortSignal.timeout(10_000),
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json() as { ok?: boolean; pending?: PendingDeposit | null; error?: string };
  if (!data.ok && !data.pending) throw new Error(data.error ?? 'Could not verify deposit status. Reload the bridge.');
  return data;
}

export function useBridgeSubmission() {
  const [pending, setPending] = useState<PendingDeposit | null>(null);
  const [ready, setReady] = useState(false);
  const [warning, setWarning] = useState('');
  useEffect(() => {
    let cancelled = false;
    request().then(data => {
      if (cancelled) return;
      setPending(data.pending ?? null);
      setReady(true);
    }).catch(() => {
      if (!cancelled) setWarning('Unable to verify previous deposits. Reload the bridge before submitting.');
    });
    return () => { cancelled = true; };
  }, []);

  async function reserve(details: Details): Promise<string> {
    const result = await request({ action: 'reserve', ...details });
    if (!result.pending?.id) throw new Error('Deposit tracking unavailable. Nothing was submitted.');
    setPending(result.pending);
    if (!result.ok) throw new Error('Another deposit needs verification. Nothing new was submitted.');
    return result.pending.id;
  }

  async function recordHash(id: string, hash: string) {
    // Even if recording fails, the on-chain deposit still needs to reach the bridge.
    setPending(prev => prev?.id === id ? { ...prev, hash } : prev);
    try { await request({ action: 'hash', id, hash }); } catch {
      setWarning(`Keep this Ethereum transaction hash for support: ${hash}`);
    }
  }

  async function acknowledge(id: string, uuid: string) {
    try {
      await request({ action: 'ack', id, uuid });
      setPending(null);
      setWarning('');
    } catch { setWarning(`Keep bridge request ${uuid} for support. Do not resubmit.`); }
  }

  async function resolve(code: string) {
    if (!pending) return;
    try {
      await request({ action: 'resolve', id: pending.id, verified: true, totp_code: code });
      setPending(null);
      setWarning('');
    } catch (error) { setWarning((error as Error).message); }
  }
  return { pending, ready, warning, reserve, recordHash, acknowledge, resolve };
}
