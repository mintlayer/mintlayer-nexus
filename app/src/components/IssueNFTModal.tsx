import { useState, useEffect, useRef } from 'react';
import { submitWithToast } from '@/lib/toastStore';
import { watchTx } from '@/lib/txWatcher';
import { CopyButton } from '@/components/CopyButton';
import { rpc } from '@/lib/client-rpc';
import { tokenManage } from '@/lib/token-manage-client';
import { toHexField } from '@/lib/token-utils';
import { TotpField } from '@/components/ui/TotpField';
import { ActionIcon } from './ui/ActionIcon';
import { PublicationConsent } from './ui/PublicationConsent';
import { ModalOverlay } from '@/components/ui/ModalOverlay';

type Mode = 'easy' | 'expert';

interface Props {
  account: number;
  ipfsEnabled: boolean;
  onClose: () => void;
  onIssued?: (tokenId: string) => void;
}

/** Strip non-alphanumeric characters and enforce max byte length (chain constraint). */
function sanitize(str: string, maxLen: number): string {
  return str.replace(/[^a-zA-Z0-9]/g, '').slice(0, maxLen);
}

const NAME_MAX = 10;
const DESC_MAX = 100;

async function sha256Hex(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(hash))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

export default function IssueNFTModal({ account, ipfsEnabled, onClose, onIssued }: Props) {
  const [mode, setMode] = useState<Mode>('easy');

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [ticker, setTicker] = useState('');
  const [destAddress, setDestAddress] = useState('');

  // Media
  const [mediaHash, setMediaHash] = useState('');
  const [mediaUri, setMediaUri] = useState('');
  const [mediaUploading, setMediaUploading] = useState(false);
  const [mediaFile, setMediaFile] = useState<File | null>(null);

  // Icon
  const [iconUri, setIconUri] = useState('');
  const [iconFile, setIconFile] = useState<File | null>(null);

  // Expert only
  const [additionalMetaUri, setAdditionalMetaUri] = useState('');

  const [error, setError] = useState<string | null>(null);
  const [issuedTokenId, setIssuedTokenId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const iconUploading = submitting && Boolean(iconFile);
  const [totp, setTotp] = useState('');
  const totpRef = useRef<HTMLInputElement>(null);

  // Pre-fill destination address with first unused address on mount
  useEffect(() => {
    rpc<{ address: string; used: boolean }[]>('address_show', { account, include_change_addresses: false })
      .then(addrs => {
        const first = addrs.find(a => !a.used) ?? addrs[addrs.length - 1];
        if (first) setDestAddress(first.address);
      })
      .catch(() => setError('Could not load the destination address. Verify your wallet before minting.'));
  }, [account]);

  async function handleMediaFile(file: File) {
    setMediaUploading(true);
    setMediaFile(file);
    setMediaHash('');
    setMediaUri('');
    setError(null);
    try {
      const hash = await sha256Hex(file);
      // SHA-256 hex is 64 chars = the full 32-byte digest, and the API cap
      // is 64 chars. Slicing the HEX to 32 kept only half the digest - no
      // off-chain verifier comparing sha256(media) could ever match it.
      setMediaHash(hash);
    } catch (err) {
      setError(`Media processing failed: ${(err as Error).message}`);
      // Leave mediaHash empty so the submit button stays disabled
    } finally {
      setMediaUploading(false);
    }
  }

  function handleIconFile(file: File) {
    setIconFile(file);
    setIconUri('');
    setError(null);
  }

  const [approved, setApproved] = useState(false);
  const publishMedia = ipfsEnabled && mediaFile && !mediaUri;
  const publishIcon = ipfsEnabled && iconFile && !iconUri;
  const publishMetadata = mode === 'easy' && ipfsEnabled && description;
  const publish = Boolean(publishMedia || publishIcon || publishMetadata);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting || mediaUploading || !mediaHash || (publish && !approved)) return;
    setError(null);
    setSubmitting(true);

    try {

      let newTokenId = '';
      await submitWithToast(async () => {
        // On-chain description must be alphanumeric only
        const onChainDescription = sanitize(description, DESC_MAX);
        const publication = publishMedia || publishIcon || publishMetadata ? new FormData() : undefined;
        if (publishMedia && mediaFile) publication?.set('media_uri', mediaFile);
        if (publishIcon && iconFile) publication?.set('icon_uri', iconFile);
        if (publishMetadata) {
          publication?.set('additional_metadata_uri', new File([JSON.stringify({ name, description })],
            'metadata.json', { type: 'application/json' }));
        }

        const r = await tokenManage('token_nft_issue_new', {
          account,
          destination_address: destAddress,
          metadata: {
            media_hash: mediaHash,
            // name/description are plain strings (the API enforces typeof
            // string); only the *_uri fields are hex-field objects.
            name,
            description: onChainDescription || null,
            ticker,
            creator: null,
            icon_uri: iconUri ? toHexField(iconUri) : null,
            media_uri: mediaUri ? toHexField(mediaUri) : null,
            additional_metadata_uri: additionalMetaUri ? toHexField(additionalMetaUri) : null,
          },
          options: {},
        }, totp, publication);
        if (!r.ok) {
          if (r.code_consumed) {
            setTotp('');
            window.setTimeout(() => totpRef.current?.focus(), 0);
            throw new Error(`${r.error} Your code was consumed - wait up to a minute for a fresh one.`);
          }
          throw new Error(r.error);
        }
        const result = r.result as { token_id: string; tx_id: string };
        newTokenId = result.token_id;
        return result.tx_id ?? 'submitted';
      }, watchTx);
      setIssuedTokenId(newTokenId);
      onIssued?.(newTokenId);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  if (issuedTokenId) {
    return (
      <ModalOverlay onClose={onClose} label="NFT issued">
        <div className="px-6 py-8 text-center">
          <h2 className="text-lg font-semibold text-gray-100 mb-2">NFT Issued!</h2>
          <p className="text-sm text-gray-400 mb-4">Your new NFT token ID:</p>
          <span className="inline-flex items-center gap-1 flex-wrap justify-center">
            <code className="block rounded bg-gray-800 px-3 py-2 text-xs font-mono text-mint-400 break-all">{issuedTokenId}</code>
            <CopyButton value={issuedTokenId} title="Copy token ID" />
          </span>
          <p className="text-xs text-gray-500 mt-3">NFT will appear in your wallet once the transaction is confirmed.</p>
          <button onClick={onClose} className="mt-6 rounded-lg bg-mint-700 hover:bg-mint-600 px-6 py-2 text-sm font-semibold text-white transition-colors">
            Close
          </button>
        </div>
      </ModalOverlay>
    );
  }

  return (
    <ModalOverlay onClose={onClose} label="Mint NFT" dismissible={!submitting}>
      <div className="flex items-center justify-between px-6 py-4 border-b border-gray-800 shrink-0">
        <h2 className="text-base font-semibold text-gray-100">Mint NFT</h2>
        <div className="flex items-center gap-3">
          <ModeToggle mode={mode} onChange={next => { if (!submitting) { setApproved(false); setMode(next); } }} />
          <button aria-label="Close" disabled={submitting} onClick={onClose} className="grid place-items-center text-gray-400 hover:text-white"><ActionIcon name="close" /></button>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="overflow-y-auto flex-1">
        <div className="px-6 py-4 space-y-4" onChangeCapture={() => setApproved(false)}>

          <div>
            <div className="flex justify-between items-baseline mb-1">
              <label htmlFor="name" className="text-xs text-gray-400">Name <span className="text-red-400">*</span></label>
              <span className={`text-xs ${name.length >= NAME_MAX ? 'text-red-400' : 'text-gray-600'}`}>{name.length}/{NAME_MAX}</span>
            </div>
            <input
              id="name"
              value={name}
              onChange={e => setName(sanitize(e.target.value, NAME_MAX))}
              placeholder="MyNFT"
              required
              className={inp}
            />
            <p className="text-xs text-gray-600 mt-1">Letters and numbers only, max {NAME_MAX} characters. Spaces and symbols are removed automatically.</p>
          </div>

          <div>
            <label htmlFor="description" className="block text-xs text-gray-400 mb-1">Description <span className="text-red-400">*</span></label>
            <textarea
              id="description"
              value={description}
              onChange={e => setDescription(mode === 'easy' ? e.target.value : sanitize(e.target.value, DESC_MAX))}
              placeholder={mode === 'easy' ? 'Describe your NFT…' : 'DescribeYourNFT'}
              required
              rows={3}
              className="w-full rounded-lg bg-gray-800 border border-gray-700 text-gray-100 placeholder:text-gray-600 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-mint-600 resize-none"
            />
            {mode === 'easy'
              ? <p className="text-xs text-gray-600 mt-1">Free text. The full description is stored on IPFS; on-chain only letters &amp; numbers are kept (chain limit).</p>
              : <p className="text-xs text-gray-600 mt-1">Letters and numbers only, max {DESC_MAX} chars (chain constraint). Spaces/symbols removed automatically.</p>
            }
          </div>

          <div>
            <label htmlFor="ticker" className="block text-xs text-gray-400 mb-1">Ticker <span className="text-red-400">*</span></label>
            <input
              id="ticker"
              value={ticker}
              onChange={e => setTicker(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
              maxLength={5}
              pattern="[A-Z0-9]{1,5}"
              placeholder="MYNFT"
              required
              className={inp}
            />
            <p className="text-xs text-gray-500 mt-1">Short identifier, up to 5 letters/digits</p>
          </div>

          {/* Media file - always shown, but label differs by mode */}
          <div>
            <label className="block text-xs text-gray-400 mb-1">
              Media file <span className="text-red-400">*</span>
              {mode === 'easy' && ipfsEnabled && (
                <span className="text-gray-500 font-normal ml-1">(hashed locally; published only after confirmation)</span>
              )}
              {mode === 'expert' && (
                <span className="text-gray-500 font-normal ml-1">(SHA-256 is computed and optionally uploaded to IPFS)</span>
              )}
            </label>
            <label className={`focus-within:ring-2 focus-within:ring-mint-400 flex flex-col items-center justify-center rounded-lg border border-dashed border-gray-700 p-5 text-center cursor-pointer hover:border-gray-500 hover:bg-gray-800/40 transition-colors ${mediaUploading ? 'opacity-60 pointer-events-none' : ''}`}>
              {mediaHash ? (
                <div className="space-y-1">
                  <p className="text-xs text-green-400 font-medium">File processed</p>
                  {mode === 'expert' && (
                    <p className="text-xs text-gray-500 font-mono">SHA-256: {mediaHash.slice(0, 16)}…{mediaHash.slice(-8)}</p>
                  )}
                  {mediaUri && <p className="text-xs text-mint-400">Using the provided media URI</p>}
                  <p className="text-xs text-gray-600 mt-1">{mediaFile?.name} - Click to replace</p>
                </div>
              ) : (
                <div className="space-y-1">
                  <p className="text-sm text-gray-400">{mediaUploading ? 'Processing…' : 'Click to select media file'}</p>
                  <p className="text-xs text-gray-600">
                    {ipfsEnabled
                      ? 'Processed locally until you confirm publication'
                      : 'Hash computed locally - enter IPFS URL manually below if needed'}
                  </p>
                </div>
              )}
              <input
                type="file"
                aria-label="Select NFT media" className="sr-only"
                disabled={mediaUploading || submitting}
                onChange={e => e.target.files?.[0] && handleMediaFile(e.target.files[0])}
              />
            </label>
          </div>

          {/* Expert-only fields */}
          {mode === 'expert' && (
            <>
              <div>
                <label htmlFor="media-hash-sha-256-hex" className="block text-xs text-gray-400 mb-1">Media hash (SHA-256 hex) <span className="text-red-400">*</span></label>
                <input
                  id="media-hash-sha-256-hex"
                  value={mediaHash}
                  readOnly={Boolean(mediaFile) || mediaUploading || submitting}
                  onChange={e => { if (!mediaFile && !mediaUploading) setMediaHash(e.target.value); }}
                  placeholder="Auto-filled when you select a file above"
                  required
                  className={inp}
                />
              </div>

              <div>
                <label htmlFor="media-uri-optional" className="block text-xs text-gray-400 mb-1">Media URI <span className="text-gray-500">(optional)</span></label>
                <input
                  id="media-uri-optional"
                  value={mediaUri}
                  onChange={e => setMediaUri(e.target.value)}
                  placeholder="ipfs://… (auto-filled on upload)"
                  className={inp}
                />
              </div>

              <div>
                <label htmlFor="icon-uri-optional" className="block text-xs text-gray-400 mb-1">Icon URI <span className="text-gray-500">(optional)</span></label>
                <div className="flex gap-2">
                  <input
                    id="icon-uri-optional"
                    value={iconUri}
                    onChange={e => setIconUri(e.target.value)}
                    placeholder="ipfs://…"
                    className={`${inp} flex-1`}
                  />
                  {ipfsEnabled && (
                    <label className={`focus-within:ring-2 focus-within:ring-mint-400 shrink-0 rounded-lg border border-gray-700 px-3 py-2 text-xs text-gray-300 cursor-pointer hover:bg-gray-800 transition-colors ${iconUploading ? 'opacity-50 pointer-events-none' : ''}`}>
                      {iconUploading ? 'Uploading…' : iconFile ? iconFile.name : 'Select icon'}
                      <input
                        type="file"
                        accept="image/*"
                        aria-label="Upload NFT icon" className="sr-only"
                        disabled={iconUploading}
                        onChange={e => e.target.files?.[0] && handleIconFile(e.target.files[0])}
                      />
                    </label>
                  )}
                </div>
              </div>

              <div>
                <label htmlFor="additional-metadata-uri-" className="block text-xs text-gray-400 mb-1">Additional metadata URI <span className="text-gray-500">(optional)</span></label>
                <input
                  id="additional-metadata-uri-"
                  value={additionalMetaUri}
                  onChange={e => setAdditionalMetaUri(e.target.value)}
                  placeholder="ipfs://…"
                  className={inp}
                />
              </div>
            </>
          )}

          {/* Easy mode: icon upload */}
          {mode === 'easy' && ipfsEnabled && (
            <div>
              <label className="block text-xs text-gray-400 mb-1">Icon image <span className="text-gray-500">(optional)</span></label>
              <label className={`focus-within:ring-2 focus-within:ring-mint-400 flex items-center gap-3 rounded-lg border border-dashed border-gray-700 px-4 py-3 cursor-pointer hover:border-gray-500 hover:bg-gray-800/40 transition-colors ${iconUploading ? 'opacity-60 pointer-events-none' : ''}`}>
                {iconFile ? (
                  <span className="text-xs text-mint-400">Selected: {iconFile.name}</span>
                ) : iconUploading ? (
                  <span className="text-sm text-gray-400">Uploading…</span>
                ) : (
                  <span className="text-sm text-gray-400">Click to select icon image…</span>
                )}
                <input
                  type="file"
                  accept="image/*"
                  aria-label="Upload NFT icon" className="sr-only"
                  disabled={iconUploading}
                  onChange={e => e.target.files?.[0] && handleIconFile(e.target.files[0])}
                />
              </label>
              <p className="text-xs text-gray-500 mt-1">Published to IPFS only after confirmation.</p>
            </div>
          )}

          {mode === 'easy' && !ipfsEnabled && (
            <div className="rounded-lg border border-amber-800 bg-amber-900/20 px-4 py-3 text-amber-300 text-xs">
              Configure an IPFS provider in{' '}
              <a href="/management/settings#ipfs" className="underline hover:text-amber-100">
                Settings &rarr; IPFS Storage
              </a>{' '}
              to enable automatic IPFS upload of media and icon (requires Advanced UI).
            </div>
          )}

          <div>
            <label htmlFor="destination-address" className="block text-xs text-gray-400 mb-1">Destination address <span className="text-red-400">*</span></label>
            <input
              id="destination-address"
              value={destAddress}
              onChange={e => setDestAddress(e.target.value)}
              placeholder="mtc1…"
              required
              className={inp}
            />
            <p className="text-xs text-gray-500 mt-1">Your address - NFT will be sent here.</p>
          </div>

          {error && (
            <div className="rounded-lg border border-red-700 bg-red-900/30 p-3 text-red-300 text-sm" role="alert">{error}</div>
          )}
        </div>

        <div className="px-6 pt-3 pb-1 text-sm text-amber-300 border-t border-gray-800">
          Issuance burns <span className="font-semibold">5 ML</span> from Account {account} (Mintlayer network fee, section 7.2).
        </div>
        <div className="px-6 pt-3 shrink-0 bg-gray-900">
          {publish && <PublicationConsent checked={approved} onChange={setApproved} disabled={submitting || mediaUploading} />}
          <TotpField value={totp} onChange={setTotp} inputRef={totpRef} disabled={submitting} />
        </div>
        <div className="flex gap-3 px-6 py-4 shrink-0 sticky bottom-0 bg-gray-900">
          <button type="button" disabled={submitting} onClick={onClose} className={cancelBtn}>Cancel</button>
          <button type="submit" disabled={submitting || mediaUploading || !mediaHash || (publish && !approved) || totp.length !== 6} className={submitBtn}>
            {submitting ? 'Minting…' : 'Mint NFT'}
          </button>
        </div>
      </form>
    </ModalOverlay>
  );
}

// ── Shared helpers ─────────────────────────────────────────────────────────────

function ModeToggle({ mode, onChange }: { mode: Mode; onChange: (m: Mode) => void }) {
  return (
    <div className="flex rounded-lg border border-gray-700 overflow-hidden text-xs font-medium">
      <button
        type="button"
        onClick={() => onChange('easy')}
        className={`px-3 py-1 transition-colors ${mode === 'easy' ? 'bg-mint-700 text-white' : 'text-gray-400 hover:text-gray-200'}`}
      >
        Easy
      </button>
      <button
        type="button"
        onClick={() => onChange('expert')}
        className={`px-3 py-1 transition-colors ${mode === 'expert' ? 'bg-mint-700 text-white' : 'text-gray-400 hover:text-gray-200'}`}
      >
        Expert
      </button>
    </div>
  );
}

const inp = 'w-full rounded-lg bg-gray-800 border border-gray-700 text-gray-100 placeholder:text-gray-600 px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-mint-600';
const cancelBtn = 'flex-1 rounded-lg border border-gray-700 px-4 py-2 text-sm text-gray-300 hover:bg-gray-800 transition-colors';
const submitBtn = 'flex-1 rounded-lg bg-mint-700 hover:bg-mint-600 px-4 py-2 text-sm font-semibold text-white transition-colors disabled:opacity-50';
