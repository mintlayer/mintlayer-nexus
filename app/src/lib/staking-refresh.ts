/** Refresh the server snapshot, never replace an in-progress form or its reviewed amounts. */
export function watchStaking(initial: string, visible: () => boolean, read: () => Promise<string>,
  notify: (state: 'changed' | 'offline' | 'current') => void) {
  let stopped = false, busy = false, offline = false;
  async function check() {
    if (busy || stopped || !visible()) return;
    busy = true;
    try {
      const revision = await read();
      if (stopped) return;
      if (revision !== initial) { stop(); notify('changed'); }
      else if (offline) { offline = false; notify('current'); }
    } catch {
      if (!stopped) { offline = true; notify('offline'); }
    } finally { busy = false; }
  }
  const timer = setInterval(check, 30_000);
  function stop() { stopped = true; clearInterval(timer); }
  return { check, stop };
}
