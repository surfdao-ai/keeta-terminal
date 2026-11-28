'use client';

import { useEffect, useState } from 'react';
import type { LaunchRecord } from '@/lib/keeta/trade-types';

type Launch = LaunchRecord;

/**
 * Horizontal ticker that scrolls recent token launches, right to left.
 *
 * The track repeats its content an even number of times and animates a
 * -50% translate, so the loop is seamless. Hover pauses the scroll; a
 * broken logo URL falls back to the symbol chip.
 */
function LaunchChip({ l }: { l: Launch }) {
  const [logoFailed, setLogoFailed] = useState(false);
  const showLogo = Boolean(l.logoUri) && !logoFailed;
  return (
    <div className="flex items-center gap-2 px-2 py-1 mr-4 rounded-lg bg-[#0d0d10] border border-zinc-800/80 shrink-0">
      {showLogo ? (
        <img
          src={l.logoUri}
          alt=""
          className="w-7 h-7 rounded bg-[#0d0d10] border border-zinc-800 shrink-0"
          referrerPolicy="no-referrer"
          onError={() => setLogoFailed(true)}
        />
      ) : (
        <div className="w-7 h-7 rounded bg-gradient-to-br from-purple-700/30 to-indigo-800/30 border border-purple-900/40 flex items-center justify-center font-mono text-[11px] font-bold text-purple-200 shrink-0">
          {l.symbol.slice(0, 3)}
        </div>
      )}
      <span className="font-mono text-[11px] text-zinc-200 truncate min-w-[70px]">
        {l.symbol}
      </span>
      <span className="font-mono text-[9px] text-zinc-500">
        {new Date(l.at).toLocaleDateString(undefined, {
          month: 'short',
          day: 'numeric',
        })}
      </span>
    </div>
  );
}

export default function TokenTicker() {
  const [launches, setLaunches] = useState<Launch[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch('/api/tokens', {
          headers: { accept: 'application/json' },
        });
        if (!r.ok) throw new Error('launches unavailable');
        const j = (await r.json()) as { launches?: Launch[] };
        if (!cancelled) setLaunches(j.launches ?? []);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) return null;
  if (!launches.length) return null;

  // Show newest first, cap at 12 so the ticker stays short.
  const items = [...launches].sort(
    (a, b) => new Date(b.at).getTime() - new Date(a.at).getTime(),
  ).slice(0, 12);

  // The track is the content repeated an EVEN number of times, so a -50%
  // translate lands exactly where it started (seamless right-to-left loop).
  // With few items, repeat more so the track is wide enough that the gap
  // never shows on a large screen.
  const estItemWidth = 170; // px, ~one launch chip
  const halfWidth = 2400; // px — ~2x a wide desktop viewport
  let copies = Math.max(2, Math.ceil((2 * halfWidth) / (items.length * estItemWidth)));
  if (copies % 2 !== 0) copies += 1; // keep it even
  const all: typeof items = [];
  for (let i = 0; i < copies; i++) all.push(...items);
  // Constant-ish speed (~80px/s — 2x the original ~40px/s) regardless of how
  // many items are on the track.
  const trackHalf = (copies / 2) * items.length * estItemWidth;
  const duration = Math.max(6, Math.round(trackHalf / 80));

  return (
    <div className="border-t border-zinc-800/60 bg-[#09090B] px-4 py-2 overflow-hidden">
      <div className="flex items-center gap-2 mb-1">
        <span className="text-[10px] font-mono text-zinc-500 uppercase tracking-wider">
          new token launches
        </span>
      </div>
      <div
        className="flex items-center whitespace-nowrap will-change-transform animate-[marquee_20s_linear_infinite]"
        style={{ animationDuration: `${duration}s` }}
        onMouseEnter={(e) => {
          e.currentTarget.style.animationPlayState = 'paused';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.animationPlayState = 'running';
        }}
      >
        {all.map((l, i) => (
          <LaunchChip key={`${l.address}-${l.at}-${i}`} l={l} />
        ))}
      </div>
    </div>
  );
}
