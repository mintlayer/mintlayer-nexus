import type { APIRoute } from 'astro';
import { spawn } from 'node:child_process';
import { json } from '@/lib/api-utils';
import { isDesktopRuntime } from '@/lib/paths';
import { safeRelativePath } from '@/lib/safe-uri';

/**
 * POST /api/desktop/open-browser
 *
 * Desktop-only helper that opens a same-origin local Nexus route (e.g. `/bridge`)
 * in the user's default OS browser where browser extensions such as MetaMask or
 * Rabby are installed, while keeping 100% of Mintlayer wallet/node traffic on
 * `127.0.0.1` / `localhost`.
 *
 * Strictly restricted to safe relative paths on the configured local loopback port
 * — arbitrary external URLs are never accepted.
 */
export const POST: APIRoute = async ({ request }) => {
  if (!isDesktopRuntime()) {
    return json({ ok: false, error: 'Only available in the desktop app' }, 404);
  }

  let requestedPath = '/bridge';
  try {
    const body = (await request.json()) as { path?: unknown };
    if (typeof body?.path === 'string') {
      requestedPath = safeRelativePath(body.path);
    }
  } catch {
    /* default to /bridge */
  }

  const rawPort = Number(process.env.PORT ?? 14321);
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 14321;
  const targetUrl = `http://localhost:${port}${requestedPath}`;

  try {
    const platform = process.platform;
    const child =
      platform === 'darwin'
        ? spawn('open', [targetUrl], { detached: true, stdio: 'ignore' })
        : platform === 'win32'
          ? spawn('rundll32', ['url.dll,FileProtocolHandler', targetUrl], {
              detached: true,
              stdio: 'ignore',
              windowsHide: true,
            })
          : spawn('xdg-open', [targetUrl], { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      /* handled softly; UI also provides Copy URL button */
    });
    child.unref();
    return json({ ok: true, url: targetUrl }, 200);
  } catch (err) {
    return json(
      { ok: false, error: (err as Error).message || 'Could not launch system browser', url: targetUrl },
      500,
    );
  }
};
