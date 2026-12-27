import { expect, it, vi } from 'vitest';
import { watchStaking } from './staking-refresh';

it('deduplicates refreshes, pauses while hidden and ignores late completion after teardown', async () => {
  vi.useFakeTimers();
  let visible = false;
  let finish!: (revision: string) => void;
  const read = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
  const onUpdate = vi.fn();
  const watcher = watchStaking('initial', () => visible, read, onUpdate);
  try {
    await vi.advanceTimersByTimeAsync(31_000);
    expect(read).not.toHaveBeenCalled();
    visible = true;
    const request = watcher.check();
    await watcher.check();
    expect(read).toHaveBeenCalledTimes(1);
    finish('initial');
    await request;
    expect(onUpdate).not.toHaveBeenCalled();
    const changed = watcher.check(); finish('new'); await changed;
    expect(onUpdate).toHaveBeenCalledWith('changed');
    const stale = watcher.check(); watcher.stop(); finish('different'); await stale;
    expect(onUpdate).toHaveBeenCalledTimes(1);
  } finally { watcher.stop(); vi.useRealTimers(); }
});
