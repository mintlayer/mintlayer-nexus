/**
 * GET /api/block-stream
 *
 * Server-Sent Events endpoint. Connects to the wallet-rpc-daemon WebSocket,
 * subscribes to wallet events, and forwards NewBlock notifications to the
 * browser. This keeps daemon credentials out of the browser entirely.
 */

import type { APIRoute } from 'astro';
import WebSocket from 'ws';
import { getRequestSessionId } from '@/lib/auth';
import { getPref } from '@/lib/prefs-db';
import { getWalletRpcWsUrl } from '@/lib/wallet-rpc';
import { invalidateWalletSnapshots } from '@/lib/wallet-selection';

export const GET: APIRoute = async ({ request }) => {
  const isAuthorized = () => {
    try {
      return getRequestSessionId(request, getPref<number>('auth.session_version') ?? 0) !== null;
    } catch {
      return false;
    }
  };
  if (!isAuthorized()) {
    return new Response('Unauthorized', { status: 401 });
  }

  // URL construction shared with the RPC client (consistent env + fallback)
  const wsUrl = getWalletRpcWsUrl();
  const username  = process.env.WALLET_RPC_USERNAME ?? '';
  const password  = process.env.WALLET_RPC_PASSWORD ?? '';
  const auth  = Buffer.from(`${username}:${password}`).toString('base64');

  const encoder = new TextEncoder();

  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let upstream: WebSocket | null = null;

  // Shared teardown: the abort listener covers normal client disconnects;
  // cancel() covers runtimes that drop the response body without firing
  // request.signal (otherwise the upstream ws + heartbeat leak per viewer).
  const teardown = () => {
    request.signal.removeEventListener('abort', teardown);
    if (heartbeat !== undefined) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    const ws = upstream;
    upstream = null;
    ws?.close();
  };

  const body = new ReadableStream({
    start(controller) {
      const authorize = () => {
        if (!request.signal.aborted && isAuthorized()) return true;
        teardown();
        try { controller.close(); } catch { /* already closed */ }
        return false;
      };
      const send = (data: Record<string, unknown>) => {
        if (!authorize()) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
        } catch {
          // controller already closed
        }
      };

      if (!authorize()) return;
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl, {
          headers: { Authorization: `Basic ${auth}` },
        });
      } catch (err) {
        console.error('[block-stream] could not connect to upstream:', err);
        send({ type: 'error', message: 'Event stream error. Try reloading the page.' });
        try { controller.close(); } catch { /* already closed */ }
        return;
      }
      upstream = ws;

      ws.on('open', () => {
        if (!authorize()) return;
        ws.send(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'subscribe_wallet_events',
          params: {},
        }));
        // Tell the browser the upstream connection is healthy
        send({ type: 'connected' });
      });

      ws.on('message', (raw) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        } catch {
          return;
        }

        // jsonrpsee subscription notification:
        // { method: "subscribe_wallet_events", params: { subscription: "...", result: <Event> } }
        const params = msg.params as Record<string, unknown> | undefined;
        const result = params?.result as Record<string, unknown> | undefined;
        if (!result || typeof result !== 'object') return;
        if ('NewBlock' in result || 'TxUpdated' in result || 'TxDropped' in result) invalidateWalletSnapshots();

        if ('NewBlock' in result) {
          send({ type: 'NewBlock' });
        } else if ('TxUpdated' in result) {
          const ev = result['TxUpdated'] as Record<string, unknown>;
          send({ type: 'TxUpdated', tx_id: ev['tx_id'], state: ev['state'] });
        } else if ('TxDropped' in result) {
          const ev = result['TxDropped'] as Record<string, unknown>;
          send({ type: 'TxDropped', tx_id: ev['tx_id'] });
        }
      });

      // Comment-style heartbeat: keeps intermediaries from idling out the
      // connection; ignored by EventSource (nit - low impact, but free).
      heartbeat = setInterval(() => {
        if (!authorize()) return;
        try { controller.enqueue(encoder.encode(': ping\n\n')); } catch { /* closed */ }
      }, 30_000);

      ws.on('error', (err) => {
        teardown();
        // Generic message only: raw ws errors embed the daemon host/port,
        // which must not reach the browser (same redaction rule as rpc.ts).
        console.error('[block-stream] upstream error:', err.message);
        send({ type: 'error', message: 'Event stream error. Try reloading the page.' });
        try { controller.close(); } catch { /* already closed */ }
      });

      ws.on('close', () => {
        teardown();
        try { controller.close(); } catch { /* already closed */ }
      });

      // Clean up when the browser disconnects
      if (request.signal.aborted) teardown();
      else request.signal.addEventListener('abort', teardown, { once: true });
    },

    cancel() {
      teardown();
    },
  });

  return new Response(body, {
    headers: {
      'Content-Type':  'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection':    'keep-alive',
      'X-Accel-Buffering': 'no', // disable nginx buffering if behind a proxy
    },
  });
};
