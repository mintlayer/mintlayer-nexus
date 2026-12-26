"use client";

import { useState } from "react";
import { rpc } from '@/lib/client-rpc';

interface Props {
  initialStatus: "Staking" | "NotStaking";
}

export default function StakingControl({ initialStatus }: Props) {
  const [status, setStatus]   = useState(initialStatus);
  const [loading, setLoading] = useState(false);
  const [error, setError]     = useState<string | null>(null);

  const isStaking = status === "Staking";

  const toggle = async () => {
    setLoading(true);
    setError(null);
    try {
      if (isStaking) {
        await rpc("staking_stop",  { account: 0 });
        setStatus("NotStaking");
      } else {
        await rpc("staking_start", { account: 0 });
        setStatus("Staking");
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div role="group" aria-label="Staking" className="flex flex-wrap items-center gap-3">
      <div className="flex items-center gap-2">
        <span className="text-sm text-gray-300" role="status">
          {isStaking ? "Staking" : "Not staking"}
        </span>
      </div>

      <button
        aria-busy={loading}
        onClick={toggle}
        disabled={loading}
        className={`min-h-11 rounded-lg px-4 py-1.5 text-sm font-medium transition-colors disabled:opacity-50 ${
          isStaking
            ? "bg-red-800 hover:bg-red-700 text-red-100"
            : "bg-mint-700 hover:bg-mint-600 text-white"
        }`}
      >
        {isStaking ? 'Stop staking' : 'Start staking'}
      </button>

      {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
    </div>
  );
}
