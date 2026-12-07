import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSessionToken, SESSION_COOKIE_NAME } from '@/lib/auth';
import { getPref } from '@/lib/prefs-db';
import { GET } from './block-stream';

vi.mock('@/lib/prefs-db', () => ({ getPref: vi.fn() }));
vi.mock('@/lib/wallet-rpc', () => ({ getWalletRpcWsUrl: () => 'ws://fixture.invalid' }));
vi.mock('ws', () => ({ default: vi.fn() }));
import WebSocket from 'ws';

function request() {
  return {
    request: new Request('https://localhost/api/block-stream', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${generateSessionToken(1)}` },
    }),
  } as Parameters<typeof GET>[0];
}

let socket: EventEmitter & { send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('SESSION_SECRET', 'test-only session key for block streams');
  vi.mocked(getPref).mockReturnValue(1);
  socket = Object.assign(new EventEmitter(), { send: vi.fn(), close: vi.fn() });
  vi.mocked(WebSocket).mockImplementation(function () { return socket as unknown as WebSocket; });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('block stream authorization', () => {
  it('closes the stream instead of forwarding new events after revocation', async () => {
    const response = await GET(request());
    const reader = response.body!.getReader();
    socket.emit('open');
    const connected = await reader.read();
    expect(Buffer.from(connected.value!).toString()).toContain('connected');
    vi.mocked(getPref).mockReturnValue(2);
    socket.emit('message', Buffer.from(JSON.stringify({ params: { result: { NewBlock: {} } } })));
    expect(await reader.read()).toMatchObject({ done: true });
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it('closes an idle stream at the next heartbeat after revocation', async () => {
    const response = await GET(request());
    vi.mocked(getPref).mockReturnValue(2);
    vi.advanceTimersByTime(30_000);
    expect(await response.body!.getReader().read()).toMatchObject({ done: true });
    expect(socket.close).toHaveBeenCalledOnce();
  });
});
