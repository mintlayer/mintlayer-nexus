"use client";

import { useEffect, useState, type KeyboardEvent } from 'react';
import type { AccountContext } from '@/lib/accounts';
import type { HistoryPage } from '@/lib/staking-history';
import { walletHeaders } from '@/lib/wallet-client';

interface Props {
  context: AccountContext;
  poolId?: string;
  initial: HistoryPage | null;
}

const periods = [30, 90, 365] as const;
type Period = typeof periods[number];
type Daily = HistoryPage['daily'];

// Anchor to the server's UTC window, not the browser's clock or time zone.
function calendar(page: HistoryPage, days: Period): Daily {
  const end = Date.parse(`${page.daily[page.daily.length - 1]?.day}T00:00:00Z`);
  if (!Number.isFinite(end)) return [];
  const counts = new Map(page.daily.map(row => [row.day, row.count]));
  return Array.from({ length: days }, (_, i) => {
    const day = new Date(end - (days - i - 1) * 86_400_000).toISOString().slice(0, 10);
    return { day, count: counts.get(day) ?? null };
  });
}

function windowCount(page: HistoryPage, days: Period, daily: Daily) {
  if (!daily.length || daily.some(row => row.count === null)) return null;
  return page.summary.counts[days] ?? null;
}

function blocks(count: number) {
  return `${count} ${count === 1 ? 'block' : 'blocks'}`;
}

function label({ day, count }: Daily[number]) {
  return `${day} UTC: ${count === null ? 'unavailable' : blocks(count)}`;
}

function Chart({ daily, href }: { daily: Daily; href: (day: string) => string }) {
  const [current, setCurrent] = useState(daily.length - 1);
  const [hovered, setHovered] = useState<number | null>(null);
  const bars = daily.length === 30;
  const peak = Math.max(1, ...daily.map(row => row.count ?? 0));
  const offset = (new Date(daily[0].day).getUTCDay() + 6) % 7;

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const step = bars ? 1 : 7;
    const targets: Record<string, number> = {
      ArrowLeft: current - step, ArrowRight: current + step,
      ArrowUp: current - 1, ArrowDown: current + 1, Home: 0, End: daily.length - 1,
    };
    const next = targets[event.key];
    if (next === undefined) return;
    event.preventDefault();
    event.currentTarget.querySelectorAll('a')[next]?.focus();
  }

  function cell(index: number) {
    const row = daily[index];
    const count = row.count;
    const fill = count === null ? 'border border-dashed border-gray-500'
      : count === 0 ? 'bg-gray-700' : bars || count / peak > 0.66 ? 'bg-mint-400'
      : count / peak > 0.33 ? 'bg-mint-600' : 'bg-mint-800';
    const height = count === null ? '100%' : count === 0 ? '3px' : `max(6px, ${100 * count / peak}%)`;
    return (
      <a key={row.day} href={href(row.day)} aria-label={label(row)} title={label(row)}
        tabIndex={index === current ? 0 : -1}
        onFocus={() => { setCurrent(index); setHovered(null); }}
        onMouseEnter={() => setHovered(index)} onMouseLeave={() => setHovered(null)}
        style={!bars && index === 0 ? { gridRowStart: offset + 1 } : undefined}
        className={`min-w-0 hover:outline hover:outline-gray-200 focus-visible:z-10 ${bars ? 'flex items-end' : `rounded-xs ${fill}`}`}>
        {bars && <span className={`w-full rounded-t-xs ${fill}`} style={{ height }} />}
      </a>
    );
  }

  // Break a year on Mondays so a narrow container never needs 53 columns.
  const strips = daily.length === 365 ? [0, 91 - offset, 182 - offset, 273 - offset] : [0];
  return (
    <div role="group" aria-label={bars ? 'Daily bars, UTC' : 'Weekly heatmap, Monday to Sunday, UTC'}
      onKeyDown={navigate} className="@container min-w-0 space-y-2 text-xs text-gray-400">
      <div className="grid gap-4 @lg:grid-cols-2 @4xl:grid-cols-4">
        {strips.map((start, i) => {
          const end = strips[i + 1] ?? daily.length;
          return (
            <div key={start} className={strips.length === 1 ? 'col-span-full min-w-0' : 'min-w-0'}>
              <div className={bars ? 'grid h-32 grid-cols-30 gap-px @lg:gap-1' : 'grid h-36 grid-flow-col grid-cols-14 grid-rows-7 gap-0.5'}>
                {Array.from({ length: end - start }, (_, j) => cell(start + j))}
              </div>
              <div className="mt-1 flex justify-between gap-1 tabular-nums">
                <span>{daily[start].day.slice(5)}</span><span>{daily[end - 1].day.slice(5)}</span>
              </div>
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap justify-between gap-2">
        <span className="text-gray-200 tabular-nums">{label(daily[hovered ?? current])}</span>
        <span>{!bars && 'Mon–Sun · Brighter = more · '}Gray = 0 · Dashed = unavailable</span>
      </div>
      <p className="sr-only">Use the arrow keys to move between days. Press Enter to view blocks for a day.</p>
    </div>
  );
}

function ProductionWindow({ context, poolId, initial, days }: Props & { days: Period }) {
  const [page, setPage] = useState(initial);
  const [failed, setFailed] = useState(false);
  const [paused, setPaused] = useState(false);
  const [retry, setRetry] = useState(0);
  const daily = page ? calendar(page, days) : [];
  const count = page && windowCount(page, days, daily);
  let status = 'Loading block production…';
  if (daily.length) {
    status = count === null ? 'Partial history. Some days are unavailable.' : `${blocks(count)} in ${days} days`;
    if (failed) status = `Refresh failed. Showing saved data. ${status}`;
  } else if (failed || page) {
    status = 'Block production unavailable.';
  }

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ account: String(context.scope), days: String(days) });
    if (poolId) query.set('pool', poolId);
    let timer: number | undefined;
    let waiting = false;
    let attempts = 0;

    async function refresh() {
      waiting = document.hidden;
      if (waiting) return;
      attempts++;
      try {
        const response = await fetch(`/api/staking-history?${query}`, {
          headers: walletHeaders(), signal: controller.signal, cache: 'no-store',
        });
        if (!response.ok) throw new Error();
        const next: HistoryPage = await response.json();
        if (controller.signal.aborted) return;
        if (!Array.isArray(next.daily) || !next.summary?.counts || !Array.isArray(next.pools)) throw new Error();
        const incomplete = windowCount(next, days, calendar(next, days)) === null;
        setFailed(false);
        setPage(next);
        window.dispatchEvent(new CustomEvent('nexus:staking-history', { detail: { context, page: next } }));
        if (incomplete && attempts < 6) timer = window.setTimeout(refresh, 5000);
        else setPaused(incomplete);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }

    function resume() {
      if (waiting && !document.hidden) void refresh();
    }
    document.addEventListener('visibilitychange', resume);
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [context, poolId, days, retry]);

  function history(day?: string) {
    const query = new URLSearchParams({ account: String(context.scope), wallet: context.walletId });
    if (day) query.set('day', day);
    if (poolId) query.set('pool', poolId);
    return `/staking/blocks?${query}`;
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <p role="status" className="text-gray-300">{status}</p>
        {(failed || paused) && <button type="button" className="min-h-11 text-mint-400 underline" onClick={() => {
          setPaused(false); setFailed(false); setRetry(value => value + 1);
        }}>{failed ? 'Retry history' : 'Continue loading'}</button>}
        <a className="text-mint-400 underline" href={history()}>Full history</a>
      </div>
      {daily.length > 0 && <Chart daily={daily} href={history} />}
    </>
  );
}

export default function BlockProduction({ context, poolId, initial }: Props) {
  const [days, setDays] = useState<Period>(30);
  return (
    <section aria-label="Block production" className="min-w-0 space-y-3 rounded-xl border border-gray-800 bg-gray-900 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-gray-200">Block production</h2>
        <div role="group" aria-label="Period" className="flex flex-wrap gap-1">
          {periods.map(period => (
            <button type="button" key={period} aria-pressed={period === days} onClick={() => setDays(period)}
              className="min-h-11 rounded-md px-2 text-sm text-gray-300 hover:bg-gray-800 aria-pressed:bg-gray-800 aria-pressed:text-mint-300">
              {period} days
            </button>
          ))}
        </div>
      </div>
      <ProductionWindow key={JSON.stringify([context.network, context.walletId, context.scope, poolId, days])}
        context={context} poolId={poolId} days={days} initial={days === 30 ? initial : null} />
    </section>
  );
}
