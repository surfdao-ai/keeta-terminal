'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/client/api';

/** One token the picker can select, in display units. */
export interface TokenCandidate {
  symbol: string;
  name: string;
  address: string;
  decimals: number;
  official: boolean;
  source: 'currencyMap' | 'kterminal' | 'wallet' | 'keespecs';
  balance: string | null;
}

interface SearchPayload {
  candidates: TokenCandidate[];
  balances: { token: string; display: string; decimals: number | null }[];
}

const SOURCE_LABEL: Record<TokenCandidate['source'], string> = {
  currencyMap: 'FX',
  kterminal: 'KTerminal',
  wallet: 'held',
  keespecs: 'network',
};

function shortAddr(a: string): string {
  return a.length > 18 ? `${a.slice(0, 10)}…${a.slice(-4)}` : a;
}

/**
 * A searchable token field: type a symbol, name or a `keeta_` address and pick
 * a result. An empty query surfaces what the wallet holds (plus its launches),
 * so "the token I actually have" is one tap. Selecting fills the field with the
 * real address the swap engine will trade with.
 */
function TokenPicker({
  label,
  value,
  onSelect,
}: {
  label: string;
  value: TokenCandidate | null;
  onSelect: (c: TokenCandidate | null) => void;
}) {
  const [query, setQuery] = useState(value?.symbol ?? '');
  const [results, setResults] = useState<TokenCandidate[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  const run = useCallback(async (q: string) => {
    const id = ++seq.current;
    setLoading(true);
    try {
      const r = await apiFetch(`/api/tokens/search?q=${encodeURIComponent(q)}`);
      if (id !== seq.current) return; // a newer search superseded this one
      if (r.ok) {
        const j = (await r.json()) as SearchPayload;
        setResults(j.candidates ?? []);
      } else {
        setResults([]);
      }
    } catch {
      if (id === seq.current) setResults([]);
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, []);

  // Debounced search while the field is open and being typed.
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => {
      void run(query);
    }, 250);
    return () => clearTimeout(t);
  }, [query, open, run]);

  // Close when clicking anywhere outside the field.
  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  function select(c: TokenCandidate | null) {
    onSelect(c);
    setQuery(c ? c.symbol : '');
    setOpen(false);
  }

  return (
    <div ref={boxRef} className="relative">
      <div className="flex items-center justify-between mb-1">
        <label className="text-[11px] text-zinc-500 uppercase tracking-wider">{label}</label>
        {value?.balance && (
          <span className="font-mono text-[10px] text-emerald-400">you hold {value.balance}</span>
        )}
      </div>
      <div className="relative">
        <input
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            onSelect(null); // editing invalidates a prior pick
            setOpen(true);
          }}
          onFocus={() => {
            setOpen(true);
            if (!query) void run('');
          }}
          placeholder="symbol, name or keeta_ address"
          aria-label={label}
          className="w-full px-3 py-2.5 rounded-lg bg-[#09090B] border border-zinc-700 font-mono text-[13px] text-zinc-100 focus:outline-none focus:border-purple-600"
        />
        {value && (
          <button
            type="button"
            onClick={() => select(null)}
            aria-label={`clear ${label}`}
            className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-600 hover:text-zinc-300 text-[13px]"
          >
            ✕
          </button>
        )}
      </div>
      {value && (
        <div className="mt-1 font-mono text-[10px] text-zinc-600 truncate" title={value.address}>
          {shortAddr(value.address)}
        </div>
      )}

      {open && (
        <div className="absolute z-20 mt-1 w-full bg-[#0d0d10] border border-zinc-700 rounded-lg overflow-hidden shadow-xl shadow-black/40 max-h-64 overflow-y-auto">
          {loading && (
            <div className="px-3 py-2 font-mono text-[12px] text-zinc-500 animate-pulse">searching…</div>
          )}
          {!loading && results.length === 0 && (
            <div className="px-3 py-2 font-mono text-[12px] text-zinc-600">
              no matches — paste a full keeta_ address
            </div>
          )}
          {results.map((c) => (
            <button
              key={c.address}
              type="button"
              onClick={() => select(c)}
              className="w-full flex items-center gap-2.5 px-3 py-2 hover:bg-[#161619] text-left border-b border-zinc-800/60 last:border-b-0"
            >
              <span className="font-mono text-[13px] text-zinc-100 shrink-0 w-20 truncate">{c.symbol}</span>
              <span className="font-mono text-[10px] text-zinc-500 truncate flex-1">
                {c.name && <span className="text-zinc-400">{c.name} · </span>}
                {shortAddr(c.address)}
              </span>
              <span className="shrink-0 font-mono text-[9px] uppercase tracking-wide text-zinc-500 bg-[#141416] border border-zinc-700 rounded px-1.5 py-0.5">
                {SOURCE_LABEL[c.source]}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

interface SwapCardProps {
  /**
   * Fire the quickBuy → prepare → confirm → sign flow for this pair. Resolves
   * when the confirm card is raised (or a no-liquidity notice shown), so the
   * swap button's busy state spans the real quote fetch — not just the POST.
   */
  onSwap: (from: string, to: string, amount: number) => Promise<void> | void;
}

/**
 * The Trade page's swap card: pick any token on the Keeta network as the source
 * and destination, enter an amount, and trade. Both sides resolve to a real
 * address (FX stable pegs, KTerminal/AlpacaDEX tokens, a raw keeta_ address, or
 * a token the wallet holds). The button only opens the normal confirm card —
 * nothing signs until the user approves it, and the daily cap still applies.
 */
export default function SwapCard({ onSwap }: SwapCardProps) {
  const [from, setFrom] = useState<TokenCandidate | null>(null);
  const [to, setTo] = useState<TokenCandidate | null>(null);
  const [amount, setAmount] = useState('10');
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);

  // One initial (empty) search on mount: it lists what the wallet holds so the
  // "from" field can be pre-filled with a token the wallet actually has.
  useEffect(() => {
    const t = setTimeout(async () => {
      try {
        const r = await apiFetch('/api/tokens/search?q=');
        if (r.ok) {
          const j = (await r.json()) as SearchPayload;
          const cands = j.candidates ?? [];
          const pick =
            cands.find((c) => c.symbol.toUpperCase() === 'USDC') ??
            cands.find((c) => c.symbol.toUpperCase() === 'KTA') ??
            cands[0] ??
            null;
          setFrom(pick);
        }
      } catch {
        /* the picker still works on focus */
      } finally {
        setReady(true);
      }
    }, 0);
    return () => clearTimeout(t);
  }, []);

  function flip() {
    const f = from;
    setFrom(to);
    setTo(f);
  }

  const n = Number(amount);
  const canTrade = !!from?.address && !!to?.address && from.address !== to.address && Number.isFinite(n) && n > 0;

  async function trade() {
    if (!canTrade || !from || !to) return;
    setBusy(true);
    try {
      // Await the parent's real work (quote → confirm card / no-liquidity
      // notice) so the button stays busy for the whole prepare, not just the
      // POST — otherwise it looks dead while the quote is fetched.
      await onSwap(from.address, to.address, n);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="bg-[#141416] border border-zinc-800 rounded-2xl p-5 mb-4">
      <div className="flex items-center justify-between mb-4">
        <div className="text-xs text-zinc-500 uppercase tracking-wider">Swap</div>
        <button
          type="button"
          onClick={flip}
          disabled={!(from || to)}
          className="text-[11px] font-mono text-purple-300 hover:text-purple-200 disabled:opacity-40"
        >
          ⇅ flip
        </button>
      </div>

      <div className="space-y-3">
        <TokenPicker label="from" value={from} onSelect={setFrom} />

        <div className="flex justify-center">
          <button
            type="button"
            onClick={flip}
            aria-label="flip direction"
            className="h-8 w-8 rounded-full bg-[#09090B] border border-zinc-700 hover:border-purple-600 text-zinc-400 hover:text-purple-200 transition"
          >
            ⇅
          </button>
        </div>

        <TokenPicker label="to" value={to} onSelect={setTo} />

        <div>
          <div className="text-[11px] text-zinc-500 uppercase tracking-wider mb-1">Amount</div>
          <input
            type="number"
            min="0"
            step="0.5"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            aria-label="amount"
            className="w-full px-3 py-2.5 rounded-lg bg-[#09090B] border border-zinc-700 font-mono text-[13px] text-right text-zinc-100 focus:outline-none focus:border-purple-600"
          />
          {from && <div className="mt-1 font-mono text-[10px] text-zinc-600">denominated in {from.symbol}</div>}
        </div>
      </div>

      <button
        type="button"
        disabled={!canTrade || busy}
        onClick={() => void trade()}
        className="mt-4 w-full px-4 py-3 rounded-lg bg-[#4C1D95] hover:bg-purple-700 disabled:opacity-40 font-mono text-[14px] text-white transition"
      >
        {busy ? 'preparing quote…' : !ready ? 'loading…' : 'swap'}
      </button>

      <p className="mt-3 text-[11px] text-zinc-600">
        Finds any token on the Keeta network — FX stable pegs, tokens created on KTerminal and
        AlpacaDEX, or a pasted keeta_ address. Swapping only opens the confirm card; nothing is
        signed until you approve it, and the daily cap still applies.
      </p>
    </div>
  );
}
