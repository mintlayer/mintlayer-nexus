import { useState } from 'react';
import IssueNFTModal from './IssueNFTModal';

interface Props {
  account: number;
  ipfsEnabled: boolean;
}

export default function IssueNFTButton({ account, ipfsEnabled }: Props) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="rounded-lg bg-mint-700 hover:bg-mint-600 px-3 py-1.5 text-sm font-semibold text-white transition-colors"
      >
        Mint NFT
      </button>

      {open && (
        <IssueNFTModal
          account={account}
          ipfsEnabled={ipfsEnabled}
          onClose={() => setOpen(false)}
          onIssued={() => window.location.reload()}
        />
      )}
    </>
  );
}
