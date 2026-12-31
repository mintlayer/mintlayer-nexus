// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import SyncStatus from './SyncStatus';

const ready = { initialWalletHeight: 1000, initialNodeHeight: 1000, initialIsSyncing: false, indexerEnabled: false };
const btc = { height: 981565, headers: 981565, syncing: false };
let bitcoin: typeof btc | null;
let indexer: { up: boolean; height: number | null; nodeUp?: boolean; synced?: boolean };
let tip: number;
let stream: { url: string; onmessage?: (e: {data: string}) => void; close: ReturnType<typeof vi.fn> };
const request = vi.fn(async (url: string, options?: RequestInit) => {
  if (url === '/api/sync-progress?chain=bitcoin') return Response.json({ bitcoin });
  if (url === '/api/indexer-status') return Response.json(indexer);
  if (url === '/api/chain-tip') return Response.json({ height: tip });
  if (url === '/api/rpc') {
    const method = JSON.parse(String(options?.body)).method;
    const result = method === 'wallet_best_block' ? { height: 1001 } : { best_block_height: 1001, is_initial_block_download: false };
    return Response.json({ ok: true, result });
  }
  throw new Error(`Unexpected request: ${url}`);
});
beforeEach(() => {
  tip = 1000;
  bitcoin = btc;
  indexer = { up: true, height: 1000 };
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('EventSource', class {
    close = vi.fn();
    constructor(public url: string) { stream = this; }
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('summarizes all four services in one button and shows heights without full bars', async () => {
  render(<SyncStatus {...ready} bitcoinEnabled indexerEnabled />);
  const row = await screen.findByRole('button', { name: /All services in sync/ });
  expect(row).toHaveAttribute('aria-expanded', 'false');
  expect(row).toHaveTextContent(/Node, wallet, indexer and Bitcoin/);
  expect(screen.queryByText(/981,565/)).toBeNull();
  fireEvent.click(row);
  expect(row).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByText(/981,565/)).toBeInTheDocument();
  expect(screen.getAllByText('In sync')).toHaveLength(4);
  expect(screen.queryByRole('progressbar')).toBeNull();
  fireEvent.click(row);
  expect(screen.queryByText(/981,565/)).toBeNull();
});

it('does not poll or list disabled services', async () => {
  render(<SyncStatus {...ready} />);
  expect(screen.getByRole('button')).toHaveTextContent('Node and wallet');
  expect(screen.queryByText(/Bitcoin|indexer/i)).toBeNull();
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/chain-tip']);
});

it('does not report all synced while checking or when the indexer is down', async () => {
  indexer = { up: false, height: null };
  render(<SyncStatus {...ready} indexerEnabled />);
  expect(screen.getByRole('button')).toHaveTextContent('Checking sync status');
  await screen.findByText('Indexer unavailable');
  fireEvent.click(screen.getByRole('button'));
  expect(screen.getByText('Unavailable')).toBeInTheDocument();
  expect(screen.queryByRole('progressbar')).toBeNull();
});

it('respects the indexer’s node probe even when the last known height matches', async () => {
  indexer = { up: true, height: 1000, nodeUp: false, synced: false };
  render(<SyncStatus {...ready} indexerEnabled />);
  expect(await screen.findByText('Indexer unavailable')).toBeInTheDocument();
});

it('never claims a missing Bitcoin reading is synchronized', async () => {
  bitcoin = null;
  render(<SyncStatus {...ready} bitcoinEnabled />);
  expect(await screen.findByText('Bitcoin unavailable')).toBeInTheDocument();
  expect(screen.queryByRole('progressbar')).toBeNull();
});

it('removes Bitcoin progress at completion without closing manually opened details', async () => {
  vi.useFakeTimers();
  bitcoin = { height: 900, headers: 1000, syncing: true };
  render(<SyncStatus {...ready} bitcoinEnabled />);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  const row = screen.getByRole('button');
  expect(row).toHaveTextContent('Bitcoin syncing');
  fireEvent.click(row);
  expect(screen.getAllByRole('progressbar')).toHaveLength(1);
  expect(screen.getByRole('progressbar', {name: 'Bitcoin'})).toHaveAttribute('value', '90');
  bitcoin = btc;
  await act(async () => vi.advanceTimersByTimeAsync(15000));
  expect(row).toHaveAttribute('aria-expanded', 'true');
  expect(row).toHaveTextContent('All services in sync');
  expect(screen.queryByRole('progressbar')).toBeNull();
});

it('keeps a compact summary and clears the progress indicator when Bitcoin catches up', async () => {
  vi.useFakeTimers();
  bitcoin = { height: 99999, headers: 100000, syncing: true };
  render(<SyncStatus {...ready} bitcoinEnabled />);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(screen.getByRole('button')).not.toHaveTextContent('100%');
  expect(screen.getByRole('progressbar')).toHaveAttribute('value', '99');
  bitcoin = btc;
  await act(async () => vi.advanceTimersByTimeAsync(15000));
  expect(screen.getByRole('button')).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('progressbar')).toBeNull();
});

it('does not invent a percentage if a syncing node has no reliable target', async () => {
  render(<SyncStatus {...ready} initialIsSyncing />);
  expect(screen.queryByText(/100%/)).toBeNull();
  expect(screen.getByRole('button')).toHaveTextContent('Node syncing');
});

it('shows real wallet progress and tolerates a one-block delay', () => {
  const view = render(<SyncStatus {...ready} initialWalletHeight={990} />);
  expect(screen.getByRole('button')).toHaveTextContent('Wallet syncing');
  expect(screen.getByRole('progressbar')).toHaveAttribute('value', '99');
  view.unmount();
  render(<SyncStatus {...ready} initialWalletHeight={999} />);
  expect(screen.getByRole('button')).toHaveTextContent('All services in sync');
});

it('uses the tip as a block reference, not a rounded 99% completion threshold', async () => {
  tip = 1001500;
  render(<SyncStatus {...ready} initialWalletHeight={1000000} initialNodeHeight={1000000} />);
  expect(await screen.findByText('Node syncing')).toBeInTheDocument();
});

it('loses the synced state on a failed wallet check and recovers without waiting for a new block', async () => {
  vi.useFakeTimers();
  render(<SyncStatus {...ready} initialWalletBlockId="previous-block" />);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  const row = screen.getByRole('button');
  fireEvent.click(row);
  expect(screen.getByText('previous-block')).toBeInTheDocument();
  request.mockResolvedValueOnce(Response.json({ ok: true, result: { best_block_height: 1000, is_initial_block_download: false } }))
    .mockRejectedValueOnce(new Error('Wallet offline'));
  await act(async () => vi.advanceTimersByTimeAsync(30000));
  expect(row).toHaveTextContent('Wallet unavailable');
  expect(screen.queryByText('previous-block')).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(30000));
  expect(row).toHaveTextContent('All services in sync');
});

it('never averages progress for multiple chains', async () => {
  bitcoin = { height: 100, headers: 500, syncing: true };
  render(<SyncStatus {...ready} initialWalletHeight={400} bitcoinEnabled />);
  await screen.findByText('2 services syncing');
  expect(screen.queryByRole('progressbar')).toBeNull();
  fireEvent.click(screen.getByRole('button'));
  expect(screen.getByRole('progressbar', { name: 'Bitcoin' })).toHaveAttribute('value', '20');
  expect(screen.getByRole('progressbar', { name: 'Wallet' })).toHaveAttribute('value', '40');
});

it('coalesces blocks received during a height read into one follow-up refresh', async () => {
  render(<SyncStatus {...ready} />);
  fireEvent.click(await screen.findByRole('button', { name: /All services in sync/ }));
  let finishNode!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { finishNode = resolve; });
  request.mockReturnValueOnce(pending)
    .mockResolvedValueOnce(Response.json({ ok: true, result: { height: 1000 } }));
  const newBlock = () => stream.onmessage?.({data: '{"type":"NewBlock"}'});
  const heightReads = () => request.mock.calls.filter(([url]) => url === '/api/rpc').length;

  act(() => { newBlock(); newBlock(); newBlock(); });
  expect(heightReads()).toBe(2);
  await act(async () => finishNode(Response.json({
    ok: true, result: { best_block_height: 1000, is_initial_block_download: false },
  })));
  expect(heightReads()).toBe(4);
  expect(screen.getAllByText('1,001')).toHaveLength(2);
});

it('drops queued height reads when unmounted', async () => {
  const view = render(<SyncStatus {...ready} />);
  await screen.findByRole('button', { name: /All services in sync/ });
  let finishNode!: (value: Response) => void;
  request.mockReturnValueOnce(new Promise<Response>(resolve => { finishNode = resolve; }));
  act(() => {
    stream.onmessage?.({data: '{"type":"NewBlock"}'});
    stream.onmessage?.({data: '{"type":"NewBlock"}'});
  });
  view.unmount();
  await act(async () => finishNode(Response.json({ ok: false })));
  expect(request.mock.calls.filter(([url]) => url === '/api/rpc')).toHaveLength(2);
});

it('refreshes on new blocks, ignores malformed events and closes the stream', async () => {
  const view = render(<SyncStatus {...ready} />);
  expect(stream.url).toBe('/api/block-stream');
  act(() => stream.onmessage?.({data: 'bad'}));
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button'));
  await act(async () => stream.onmessage?.({data: '{"type":"NewBlock"}'}));
  expect(screen.getAllByText('1,001')).toHaveLength(2);
  expect(within(screen.getByRole('button')).queryByText(/live/i)).toBeNull();
  view.unmount();
  expect(stream.close).toHaveBeenCalled();
});
