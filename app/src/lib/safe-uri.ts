/**
 * Safe external URI handling.
 *
 * Chain-controlled metadata (token metadata_uri etc.) must never be rendered
 * directly as an <a href>: React does not sanitize the URL scheme, so a
 * `javascript:` URI becomes a stored XSS sink. URIs are rendered as links
 * only when they parse as https: (or ipfs:, mapped to a gateway); anything
 * else degrades to plain text.
 */

/**
 * Sanitize a user-supplied relative redirect target (the login `next=`
 * parameter). Returns the path only when it is a same-origin relative URL;
 * anything else degrades to '/'.
 *
 * Protocol-relative '//host' is rejected, and so is any backslash form:
 * WHATWG URL parsing treats '\' as '/' for special schemes, so '/\\evil.com'
 * and '/\\/evil.com' resolve cross-origin even though they start with '/'
 * (new URL('/\\evil.com', 'http://x.test').href === 'http://evil.com/').
 */
export function safeRelativePath(raw: string): string {
  // Anything outside printable ASCII (control chars AND higher code points
  // like U+2028) crashes the login redirect: undici rejects it as a header
  // value, and the throw happens after the session was minted (or after
  // setup credentials were promoted) - an avoidable 500 on a crafted
  // ?next=. Degrade like every other unsafe value.
  if (/[^\x21-\x7e]/.test(raw)) return '/';
  return raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/\\') ? raw : '/';
}

export const DEFAULT_IPFS_GATEWAY = 'https://ipfs.io/ipfs/';

// Keep browser image URLs and the server's IPFS proxy on one path grammar.
const CID_RE = /^(?:Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{8,})$/;
const SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function ipfsPath(raw: string): string | null {
  const segments = raw.split('/').filter(Boolean);
  if (!segments.length || segments.length > 4 || !CID_RE.test(segments[0])) return null;
  if (segments.slice(1).some(s => s === '.' || s === '..' || !SEGMENT_RE.test(s))) return null;
  return segments.join('/');
}

export function nftImageUri(raw: string | null): string | null {
  const uri = raw?.trim();
  if (!uri) return null;
  if (/^https:/i.test(uri) && import.meta.env.PUBLIC_REMOTE_TOKEN_MEDIA !== 'true') return null;
  if (!/^ipfs:/i.test(uri)) return safeImageUri(uri);
  const path = ipfsPath(uri.slice(5).split(/[?#]/, 1)[0]);
  return path ? `/ipfs/${path}` : null;
}

export function getIpfsGateway(): string {
  const raw = process.env.PUBLIC_IPFS_GATEWAY;
  if (!raw) return DEFAULT_IPFS_GATEWAY;
  return raw.endsWith('/') ? raw : raw + '/';
}

/**
 * Resolve a chain-supplied URI to a safe https: href, or null when the URI
 * must not be rendered as a link (unknown scheme, javascript:, data:, http:,
 * unparseable garbage).
 */
export function safeExternalUri(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (url.protocol === 'https:') return url.toString();

  if (url.protocol === 'ipfs:') {
    // ipfs://<cid>[/path] → gateway URL. new URL() puts the CID in `host`.
    const cid = url.host || url.pathname.replace(/^\/+/, '');
    if (!cid) return null;
    const path = url.pathname.replace(/^\/+/, '');
    const search = url.search; // preserve query (filename hints etc.)
    return getIpfsGateway() + cid + (path ? '/' + path : '') + search;
  }

  // http: (insecure downgrade), javascript:, data:, vbscript:, anything else
  return null;
}

/**
 * Resolve a chain-supplied URI to a safe <img src>, or null when it must not
 * be rendered as an image.
 *
 * Unlike links, images cannot execute scripts - but they DO fetch the remote
 * resource, so an unfiltered chain-controlled icon_uri/metadata_uri would let
 * a token issuer turn every wallet that lists the token into a tracking
 * beacon (IP + user-agent + view timing) for arbitrary schemes. Only https:
 * (plus ipfs: mapped to the gateway) and self-contained data:image/ URIs are
 * allowed; everything else degrades to the placeholder.
 */
export function safeImageUri(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // data:image/... payloads never touch the network; scripts inside an <img>
  // context do not execute. Anything but a strict image data URI is rejected.
  if (/^data:image\/[a-z0-9.!#$&^+\-_.]+[;,]/i.test(trimmed)) return trimmed;
  // Same-origin gateway paths ('/ipfs/…' from the bridge-sdk metadata
  // pipeline) only ever hit our own proxy, so they carry no third-party
  // beacon risk. Protocol-relative '//' and backslash forms are rejected:
  // they can smuggle a foreign host past the same-origin check.
  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.includes('\\')) {
    return trimmed;
  }
  return safeExternalUri(trimmed);
}
