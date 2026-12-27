// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AccountContext } from '@/lib/accounts';
import type { HistoryPage } from '@/lib/staking-history';
import BlockProduction from './BlockProduction';

const context: AccountContext = {
  walletId: 'wallet+1', network: 'testnet', accounts: [{ index: 0, name: null }], scope: 'all',
};
const fetchHistory = vi.fn<typeof fetch>();
const updated = vi.fn();

function page(days = 30): HistoryPage {
  const daily = Array.from({ length: days }, (_, i) => ({
    day: new Date(Date.UTC(2024, 2, 1 - days + i + 1)).toISOString().slice(0, 10),
    count: i === days - 1 ? 2 : 0,
  }));
  return {
    blocks: [], hasMore: false, complete: true, total: 2, missingTimestamps: 0, daily, pools: [],
    summary: { counts: { 30: 2, 90: 2, 365: 2 }, lastTimestamp: null },
  };
}

beforeEach(() => {
  document.body.dataset.walletId = context.walletId;
  document.body.dataset.network = context.network;
  window.addEventListener('nexus:staking-history', updated);
  vi.stubGlobal('fetch', fetchHistory.mockReset().mockImplementation(() => new Promise(() => {})));
});

afterEach(() => {
  window.removeEventListener('nexus:staking-history', updated);
  updated.mockClear();
  delete document.body.dataset.walletId;
  delete document.body.dataset.network;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('shows 30 UTC bars, sends wallet headers and links to scoped daily and full pool history', async () => {
  fetchHistory.mockResolvedValueOnce(Response.json(page()));
  render(<BlockProduction context={context} poolId="pool/1" initial={null} />);
  const chart = await screen.findByRole('group', { name: /daily bars/i });
  expect(fetchHistory).toHaveBeenCalledWith('/api/staking-history?account=all&days=30&pool=pool%2F1', expect.objectContaining({
    headers: { 'X-Nexus-Wallet': context.walletId, 'X-Nexus-Network': context.network },
  }));
  expect(updated.mock.calls[0][0].detail).toEqual({ context, page: page() });
  expect(within(chart).getAllByRole('link')).toHaveLength(30);
  const leapDay = within(chart).getByRole('link', { name: '2024-02-29 UTC: 0 blocks' });
  expect(leapDay).toHaveAttribute('href', '/staking/blocks?account=all&wallet=wallet%2B1&day=2024-02-29&pool=pool%2F1');
  expect(screen.getByRole('link', { name: /full history/i })).toHaveAttribute('href', '/staking/blocks?account=all&wallet=wallet%2B1&pool=pool%2F1');
  act(() => leapDay.focus());
  fireEvent.keyDown(leapDay, { key: 'ArrowRight' });
  expect(document.activeElement).toHaveAccessibleName('2024-03-01 UTC: 2 blocks');
});

it('distinguishes omitted and unknown days from confirmed zero in partial initial data', () => {
  const partial = page();
  partial.daily.splice(27, 1);
  partial.daily[26].count = null;
  partial.summary.counts[30] = null;
  render(<BlockProduction context={context} initial={partial} />);
  expect(screen.getByRole('status')).toHaveTextContent(/partial/i);
  expect(screen.getByLabelText('2024-02-27 UTC: unavailable')).toBeVisible();
  expect(screen.getByLabelText('2024-02-28 UTC: unavailable')).toBeVisible();
  expect(screen.getByLabelText('2024-02-29 UTC: 0 blocks')).toBeVisible();
});

it('switches to weekly heatmaps, cancelling and ignoring stale responses', async () => {
  let finish!: (response: Response) => void;
  fetchHistory.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(Response.json(page(90))).mockResolvedValueOnce(Response.json(page(365)));
  render(<BlockProduction context={{ ...context, scope: 0 }} initial={page()} />);
  for (const days of [90, 365]) {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: `${days} days` })); });
    const chart = screen.getByRole('group', { name: /heatmap/i });
    expect(chart.querySelectorAll('a')).toHaveLength(days);
    expect(fetchHistory.mock.lastCall?.[0]).toBe(`/api/staking-history?account=0&days=${days}`);
    const last = screen.getByLabelText('2024-03-01 UTC: 2 blocks');
    act(() => last.focus());
    fireEvent.keyDown(last, { key: 'ArrowLeft' });
    expect(document.activeElement).toHaveAccessibleName('2024-02-23 UTC: 0 blocks');
  }
  expect(fetchHistory.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(async () => finish(Response.json(page())));
  expect(updated).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('group', { name: /heatmap/i }).querySelectorAll('a')).toHaveLength(365);
});

it('pauses backfill when hidden, resumes when visible and caps retries', async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const pending = page();
  pending.complete = false;
  pending.summary.counts[30] = null;
  pending.daily[0].count = null;
  fetchHistory.mockImplementation(async () => Response.json(pending));
  render(<BlockProduction context={context} initial={null} />);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(fetchHistory).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  await act(async () => { fireEvent(document, new Event('visibilitychange')); });
  expect(fetchHistory).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(600_000));
  expect(fetchHistory).toHaveBeenCalledTimes(6);
  fetchHistory.mockResolvedValueOnce(Response.json(page()));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Continue loading' })); });
  expect(fetchHistory).toHaveBeenCalledTimes(7);
  expect(screen.getByRole('status')).toHaveTextContent('2 blocks in 30 days');
});

it('stops polling once this window is confirmed, even if older history remains', async () => {
  vi.useFakeTimers();
  const ready = { ...page(), complete: false, total: null };
  const partial = page();
  partial.daily[0].count = null;
  fetchHistory.mockResolvedValueOnce(Response.json(partial)).mockResolvedValueOnce(Response.json(ready));
  render(<BlockProduction context={context} initial={null} />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByRole('status')).toHaveTextContent(/partial/i);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(screen.getByRole('status')).toHaveTextContent('2 blocks in 30 days');
  expect(fetchHistory).toHaveBeenCalledTimes(2);
});

it('keeps available days and marks saved partial data when refresh fails', async () => {
  const partial = page();
  partial.daily[0].count = null;
  fetchHistory.mockRejectedValueOnce(new Error('offline'));
  render(<BlockProduction context={context} initial={partial} />);
  expect(await screen.findByText(/refresh failed/i)).toHaveTextContent(/partial/i);
  expect(screen.getByLabelText('2024-03-01 UTC: 2 blocks')).toBeVisible();
  expect(updated).not.toHaveBeenCalled();
});

it('reports failed requests without inventing zero counts or publishing data', async () => {
  fetchHistory.mockResolvedValueOnce(Response.json({ error: 'offline' }, { status: 503 }));
  render(<BlockProduction context={context} initial={null} />);
  expect(await screen.findByText(/unavailable/i)).toBeVisible();
  expect(screen.queryByText(/0 blocks/)).toBeNull();
  expect(updated).not.toHaveBeenCalled();
});
