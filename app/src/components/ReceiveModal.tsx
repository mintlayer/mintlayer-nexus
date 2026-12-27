"use client";

import { useState, useEffect } from "react";
import { QRCodeSVG } from "qrcode.react";
import { accountLabel, type AccountContext } from '@/lib/accounts';
import { rpc } from '@/lib/client-rpc';
import { ModalOverlay } from '@/components/ui/ModalOverlay';

type State =
  | { status: "loading" }
  | { status: "ready"; address: string }
  | { status: "error"; message: string };

export default function ReceiveModal({ context }: { context: AccountContext }) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="inline-flex items-center gap-2 rounded-lg bg-gray-800 hover:bg-gray-700 px-4 py-2 text-sm text-gray-200 transition-colors"
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="8 17 12 21 16 17" />
          <line x1="12" y1="3" x2="12" y2="21" />
        </svg>
        Receive
      </button>

      {open && (
        <ModalOverlay onClose={() => setOpen(false)} label="Receive address" maxWidth="max-w-sm">
          <div className="p-6">
            {/* Header */}
            <div className="flex items-center justify-between mb-5">
              <h2 className="text-base font-semibold text-gray-100">Receive</h2>
              <button
                onClick={() => setOpen(false)}
                className="text-gray-500 hover:text-gray-300 transition-colors"
                aria-label="Close"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>

            <ReceiveAccount
              key={JSON.stringify([context.walletId, context.network, context.scope, context.accounts.length])}
              context={context}
            />
          </div>
        </ModalOverlay>
      )}
    </>
  );
}

function ReceiveAccount({ context }: { context: AccountContext }) {
  const [choice, setChoice] = useState("");
  const selected = context.scope === 'all' ? choice : String(context.scope);
  const account = context.accounts.find(item => String(item.index) === selected);

  return (
    <>
      {context.scope === 'all' ? (
        <label className="block mb-4 text-sm text-gray-300">
          Receive into
          <select
            value={choice}
            onChange={event => setChoice(event.target.value)}
            className="mt-1 w-full rounded-lg bg-gray-800 px-3 py-2 text-gray-100"
          >
            <option value="" disabled>Choose an account</option>
            {context.accounts.map(item => (
              <option key={item.index} value={item.index}>
                {accountLabel(item)}{item.name?.trim() && ` (#${item.index})`}
              </option>
            ))}
          </select>
        </label>
      ) : account && context.accounts.length > 1 && (
        <p className="mb-4 break-all text-sm text-gray-300">
          Receive into {accountLabel(account)}{account.name?.trim() && ` (#${account.index})`}
        </p>
      )}
      {account && <ReceiveAddress key={account.index} account={account.index} context={context} />}
    </>
  );
}

function ReceiveAddress({ account, context }: { account: number; context: AccountContext }) {
  const { walletId, network } = context;
  const [state, setState] = useState<State>({ status: "loading" });
  const [load, setLoad] = useState({ generate: false });
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let active = true;
    // rpc reads its wallet headers from the document on each call. Don't let a
    // late lookup allocate an address in a replacement wallet or a closed dialog.
    function verifyPage() {
      const page = document.body.dataset;
      if (page.walletId !== walletId || page.network !== network) {
        throw new Error('Wallet changed. Refresh and verify your wallet.');
      }
    }
    async function loadAddress() {
      setState({ status: "loading" });
      setCopied(false);
      try {
        verifyPage();
        if (!load.generate) {
          const addresses = await rpc<Array<{ address: string; used: boolean; purpose: string }>>(
            "address_show", { account, include_change_addresses: false }
          );
          if (!active) return;
          verifyPage();
          const unused = addresses.find(a => a.purpose === "Receive" && !a.used);
          if (unused) {
            setState({ status: "ready", address: unused.address });
            return;
          }
        }
        const result = await rpc<{ address: string }>("address_new", { account });
        if (!active) return;
        verifyPage();
        setState({ status: "ready", address: result.address });
      } catch (err) {
        if (active) setState({ status: "error", message: (err as Error).message });
      }
    }
    void loadAddress();
    return () => { active = false; };
  }, [account, walletId, network, load]);

  const copy = async (address: string) => {
    await navigator.clipboard.writeText(address);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <>
      {state.status === "loading" && (
        <p role="status" className="loading-state justify-center py-10">Loading address</p>
      )}

      {state.status === "error" && (
        <div role="alert" className="rounded-lg border border-red-700 bg-red-900/30 p-4 text-red-300 text-sm">
          <strong>Error:</strong> {state.message}
          <button onClick={() => setLoad({ generate: false })} className="block mt-2 text-xs underline hover:text-red-100">
            Try again
          </button>
        </div>
      )}

      {state.status === "ready" && (
        <div className="flex flex-col items-center gap-4">
          <p className="text-xs text-gray-500 text-center">
            Share this address to receive ML or any Mintlayer token.
          </p>

          {/* QR code */}
          <div className="bg-white rounded-xl p-3">
            <QRCodeSVG
              value={state.address}
              size={200}
              level="M"
              includeMargin={false}
            />
          </div>

          {/* Address */}
          <div className="w-full">
            <p className="font-mono text-xs text-gray-300 break-all bg-gray-800 rounded-lg px-3 py-2 text-center leading-relaxed">
              {state.address}
            </p>
          </div>

          {/* Copy button */}
          <button
            onClick={() => copy(state.address)}
            className={`w-full rounded-lg px-4 py-2 text-sm font-medium transition-colors ${
              copied
                ? "bg-mint-700 text-white"
                : "bg-gray-700 hover:bg-gray-600 text-gray-100"
            }`}
          >
            {copied ? "Copied!" : "Copy Address"}
          </button>

          {/* New address */}
          <button
            onClick={() => setLoad({ generate: true })}
            className="text-xs text-gray-500 hover:text-gray-300 transition-colors underline"
          >
            Generate new address
          </button>
        </div>
      )}
    </>
  );
}
