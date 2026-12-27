import { useState, useEffect, useRef } from 'react';
import { submitWithToast } from '@/lib/toastStore';
import { watchTx } from '@/lib/txWatcher';
import { CopyButton } from '@/components/CopyButton';
import { rpc } from '@/lib/client-rpc';
import { issuedTokensKey, readIssuedTokens } from '@/lib/wallet-client';
import { tokenManage } from '@/lib/token-manage-client';
import { toHexField } from '@/lib/token-utils';
import { TotpField } from '@/components/ui/TotpField';
import { ActionIcon } from './ui/ActionIcon';
import { PublicationConsent } from './ui/PublicationConsent';
import { ModalOverlay } from '@/components/ui/ModalOverlay';
import { isValidAmount } from '@/lib/validation';

type SupplyType = 'Fixed' | 'Lockable' | 'Unlimited';
type Mode = 'easy' | 'expert';

interface Props {
  account: number;
  ipfsEnabled: boolean;
  onClose: () => void;
  onIssued?: (tokenId: string) => void;
}

export default function IssueTokenModal({ account, ipfsEnabled, onClose, onIssued }: Props) {
  const [mode, setMode] = useState<Mode>('easy');

  // Easy mode fields
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [logoFile, setLogoFile] = useState<File | null>(null);

  // Shared fields
  const [ticker, setTicker] = useState('');
  const [decimals, setDecimals] = useState(8);
  const [supplyType, setSupplyType] = useState<SupplyType>('Fixed');
  const [fixedAmount, setFixedAmount] = useState('');
  const [isFreezable, setIsFreezable] = useState(false);
  const [destAddress, setDestAddress] = useState('');

  // Expert mode fields
  const [metadataUri, setMetadataUri] = useState('');
  const [metadataFile, setMetadataFile] = useState<File | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [issuedTokenId, setIssuedTokenId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [totp, setTotp] = useState('');
  const totpRef = useRef<HTMLInputElement>(null);

  // Pre-fill authority address with first unused address on mount
  useEffect(() => {
    rpc<{ address: string; used: boolean }[]>('address_show', { account, include_change_addresses: false })
      .then(addrs => {
        const first = addrs.find(a => !a.used) ?? addrs[addrs.length - 1];
        if (first) setDestAddress(first.address);
      })
      .catch(() => setError('Could not load the authority address. Verify your wallet before minting.'));
  }, [account]);

  const [approved, setApproved] = useState(false);
  const easy = mode === 'easy' && ipfsEnabled;
  const publish = easy || (mode === 'expert' && metadataFile !== null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    setError(null);
    if (publish && !approved) return;
    setSubmitting(true);

    const token_supply =
      supplyType === 'Fixed'
        ? { type: 'Fixed', content: { decimal: fixedAmount } }
        : { type: supplyType };

    try {
      const publication = publish ? new FormData() : undefined;
      if (easy && publication) {
        publication.set('token_name', name);
        publication.set('token_description', description);
        if (logoFile) publication.set('logo', logoFile);
      } else if (metadataFile) {
        publication?.set('metadata_uri', metadataFile);
      }

      let newTokenId = '';
      const newTxId = await submitWithToast(async () => {
        // A fixed supply is denominated in the token's own decimals: 0.555
        // with Decimals = 2 is rejected by the daemon pre-sign - knowable
        // here, so fail before the TOTP code is consumed.
        if (supplyType === 'Fixed' && !isValidAmount(fixedAmount, decimals)) {
          throw new Error(
            `Fixed supply "${fixedAmount}" has more decimal places than the token's ${decimals} decimal places`,
          );
        }
        const r = await tokenManage('token_issue_new', {
          account,
          destination_address: destAddress,
          metadata: {
            token_ticker: ticker,
            number_of_decimals: decimals,
            metadata_uri: mode === 'expert' && !publish && metadataUri ? toHexField(metadataUri) : '',
            token_supply,
            is_freezable: isFreezable,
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

      // Persist to localStorage so "My Issued Tokens" can show it even at zero balance
      try {
        const key = issuedTokensKey(account);
        if (!key) return;
        const stored = JSON.parse(readIssuedTokens(account)) as Array<{ tokenId: string; ticker: string; decimals: number; issuedAt: number; txId?: string }>;
        stored.unshift({ tokenId: newTokenId, ticker, decimals, issuedAt: Date.now(), txId: newTxId });
        localStorage.setItem(key, JSON.stringify(stored));
      } catch { /* ignore - non-critical */ }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  if (issuedTokenId) {
    return (
      <ModalOverlay onClose={onClose} label="Token issued">
        <div className="px-6 py-8 text-center">
          <h2 className="text-lg font-semibold text-gray-100 mb-2">Token Issued!</h2>
          <p className="text-sm text-gray-400 mb-4">Your new token ID:</p>
          <span className="inline-flex items-center gap-1 flex-wrap justify-center">
            <code className="block rounded bg-gray-800 px-3 py-2 text-xs font-mono text-mint-400 break-all">{issuedTokenId}</code>
            <CopyButton value={issuedTokenId} title="Copy token ID" />
          </span>
          <p className="text-xs text-gray-500 mt-3">Token will appear in your wallet once the transaction is confirmed.</p>
          <button onClick={onClose} className="mt-6 rounded-lg bg-mint-700 hover:bg-mint-600 px-6 py-2 text-sm font-semibold text-white transition-colors">
            Close
          </button>
        </div>
      </ModalOverlay>
    );
  }

  return (
    <ModalOverlay onClose={onClose} label="Issue fungible token" dismissible={!submitting}>
      <div className="flex items-center justify-between px-6 py-4 border-b border-gray-800 shrink-0">
        <h2 className="text-base font-semibold text-gray-100">Issue Fungible Token</h2>
        <div className="flex items-center gap-3">
          <ModeToggle mode={mode} onChange={next => { if (!submitting) { setApproved(false); setMode(next); } }} />
          <button aria-label="Close" disabled={submitting} onClick={onClose} className="grid place-items-center text-gray-400 hover:text-white"><ActionIcon name="close" /></button>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="overflow-y-auto flex-1">
        <div className="px-6 py-4 space-y-4" onChangeCapture={() => setApproved(false)}>

          {/* ── Easy mode extra fields ─────────────────────────────────────── */}
          {mode === 'easy' && (
            <>
              <div>
                <label htmlFor="token-name" className="block text-xs text-gray-400 mb-1">Token name <span className="text-red-400">*</span></label>
                <input
                  id="token-name"
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder="My Token"
                  required
                  className={input}
                />
              </div>

              <div>
                <label htmlFor="description" className="block text-xs text-gray-400 mb-1">Description</label>
                <textarea
                  value={description}
                  onChange={e => setDescription(e.target.value)}
                  placeholder="Describe your token…"
                  rows={2}
                  className="w-full rounded-lg bg-gray-800 border border-gray-700 text-gray-100 placeholder:text-gray-600 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-mint-600 resize-none"
                />
              </div>
            </>
          )}

          {/* ── Shared fields ──────────────────────────────────────────────── */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor="ticker" className="block text-xs text-gray-400 mb-1">Ticker <span className="text-red-400">*</span></label>
              <input
                id="ticker"
                value={ticker}
                onChange={e => setTicker(e.target.value.toUpperCase())}
                maxLength={5}
                placeholder="MYTKN"
                required
                className={input}
              />
              <p className="text-xs text-gray-500 mt-1">Up to 5 characters</p>
            </div>
            <div>
              <label htmlFor="decimals" className="block text-xs text-gray-400 mb-1">Decimals <span className="text-red-400">*</span></label>
              <input
                id="decimals"
                type="number"
                min={0}
                max={18}
                value={decimals}
                onChange={e => setDecimals(Number(e.target.value))}
                required
                className={input}
              />
            </div>
          </div>

          <div>
            <label className="block text-xs text-gray-400 mb-2">Total supply <span className="text-red-400">*</span></label>
            <div className="flex gap-4 mb-2">
              {(['Fixed', 'Lockable', 'Unlimited'] as const).map(t => (
                <label key={t} className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="radio"
                    name="supplyType"
                    value={t}
                    checked={supplyType === t}
                    onChange={() => setSupplyType(t)}
                    className="accent-mint-500"
                  />
                  <span className="text-sm text-gray-300">{t}</span>
                </label>
              ))}
            </div>
            {supplyType === 'Fixed' && (
              <input
                type="number"
                min="0"
                step="any"
                value={fixedAmount}
                onChange={e => setFixedAmount(e.target.value)}
                placeholder="Total supply"
                required
                className={input}
              />
            )}
            {supplyType === 'Lockable' && (
              <p className="text-xs text-gray-500">Mintable until the authority locks it.</p>
            )}
            {supplyType === 'Unlimited' && (
              <p className="text-xs text-gray-500">Can be minted forever without limit.</p>
            )}
          </div>

          <label className="flex items-center gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={isFreezable}
              onChange={e => setIsFreezable(e.target.checked)}
              className="rounded accent-mint-500"
            />
            <span className="text-sm text-gray-300">Allow token to be frozen</span>
          </label>

          {/* ── Easy: logo upload / Expert: metadata URI ───────────────────── */}
          {mode === 'easy' ? (
            ipfsEnabled ? (
              <div>
                <label className="block text-xs text-gray-400 mb-1">Logo image <span className="text-gray-500">(optional)</span></label>
                <label className="focus-within:ring-2 focus-within:ring-mint-400 flex items-center gap-3 rounded-lg border border-dashed border-gray-700 px-4 py-3 cursor-pointer hover:border-gray-500 hover:bg-gray-800/40 transition-colors">
                  {logoFile ? (
                    <span className="text-sm text-green-400">{logoFile.name}</span>
                  ) : (
                    <span className="text-sm text-gray-400">Click to select logo image…</span>
                  )}
                  <input
                    type="file"
                    accept="image/*"
                    aria-label="Select token logo" className="sr-only"
                    onChange={e => setLogoFile(e.target.files?.[0] ?? null)}
                  />
                </label>
                <p className="text-xs text-gray-500 mt-1">Published to IPFS only after you confirm and authorize minting.</p>
              </div>
            ) : (
              <div className="rounded-lg border border-amber-800 bg-amber-900/20 px-4 py-3 text-amber-300 text-xs">
                Configure an IPFS provider in{' '}
                <a href="/management/settings#ipfs" className="underline hover:text-amber-100">
                  Settings &rarr; IPFS Storage
                </a>{' '}
                to enable automatic IPFS upload of logo and metadata (requires Advanced UI).
              </div>
            )
          ) : (
            <div>
              <label htmlFor="metadata-uri-optional" className="block text-xs text-gray-400 mb-1">Metadata URI <span className="text-gray-500">(optional)</span></label>
              <div className="flex gap-2">
                <input
                  id="metadata-uri-optional"
                  value={metadataUri}
                  onChange={e => { setMetadataFile(null); setMetadataUri(e.target.value); }}
                  placeholder="ipfs://… or https://…"
                  className={`${input} flex-1`}
                />
                {ipfsEnabled && (
                  <label className={`focus-within:ring-2 focus-within:ring-mint-400 shrink-0 rounded-lg border border-gray-700 px-3 py-2 text-xs text-gray-300 cursor-pointer hover:bg-gray-800 transition-colors ${submitting ? 'opacity-50 pointer-events-none' : ''}`}>
                    {metadataFile?.name ?? 'Choose file'}
                    <input type="file" aria-label="Upload token metadata" className="sr-only" disabled={submitting} onChange={e => {
                      const file = e.target.files?.[0];
                      if (file) { setMetadataUri(''); setMetadataFile(file); }
                      e.target.value = '';
                    }} />
                  </label>
                )}
              </div>
              {!ipfsEnabled && (
                <p className="text-xs text-gray-500 mt-1">
                  Configure <a href="/management/settings#ipfs" className="underline hover:text-gray-300">Settings &rarr; IPFS Storage</a> to enable IPFS upload.
                </p>
              )}
            </div>
          )}

          <div>
            <label htmlFor="authority-address" className="block text-xs text-gray-400 mb-1">Authority address <span className="text-red-400">*</span></label>
            <input
              id="authority-address"
              value={destAddress}
              onChange={e => setDestAddress(e.target.value)}
              placeholder="mtc1…"
              required
              className={input}
            />
            <p className="text-xs text-gray-500 mt-1">Your address - will have authority to mint, freeze, and modify this token.</p>
          </div>

          {error && (
            <div className="rounded-lg border border-red-700 bg-red-900/30 p-3 text-red-300 text-sm" role="alert">{error}</div>
          )}
        </div>

        <div className="px-6 pt-3 pb-1 text-sm text-amber-300 border-t border-gray-800">
          Issuance burns <span className="font-semibold">100 ML</span> from Account {account} (Mintlayer network fee, section 7.2).
        </div>
        <div className="px-6 pt-3 shrink-0 bg-gray-900">
          {publish && <PublicationConsent checked={approved} onChange={setApproved} disabled={submitting} />}
          <TotpField value={totp} onChange={setTotp} inputRef={totpRef} disabled={submitting} />
        </div>
        <div className="flex gap-3 px-6 py-4 shrink-0 sticky bottom-0 bg-gray-900">
          <button type="button" disabled={submitting} onClick={onClose} className={cancelBtn}>Cancel</button>
          <button type="submit" disabled={submitting || (publish && !approved) || totp.length !== 6} className={submitBtn}>
            {submitting ? 'Minting…' : 'Mint Token'}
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

const input = 'w-full rounded-lg bg-gray-800 border border-gray-700 text-gray-100 placeholder:text-gray-600 px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-mint-600';
const cancelBtn = 'flex-1 rounded-lg border border-gray-700 px-4 py-2 text-sm text-gray-300 hover:bg-gray-800 transition-colors';
const submitBtn = 'flex-1 rounded-lg bg-mint-700 hover:bg-mint-600 px-4 py-2 text-sm font-semibold text-white transition-colors disabled:opacity-50';
