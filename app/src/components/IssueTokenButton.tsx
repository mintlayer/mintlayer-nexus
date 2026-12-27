import { useState } from 'react';
import IssueTokenModal from './IssueTokenModal';

interface Props {
  account: number;
  ipfsEnabled: boolean;
}

export default function IssueTokenButton({ account, ipfsEnabled }: Props) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="rounded-lg bg-mint-700 hover:bg-mint-600 px-3 py-1.5 text-sm font-semibold text-white transition-colors"
      >
        Mint Token
      </button>

      {open && (
        <IssueTokenModal
          account={account}
          ipfsEnabled={ipfsEnabled}
          onClose={() => setOpen(false)}
          onIssued={() => window.location.reload()}
        />
      )}
    </>
  );
}
