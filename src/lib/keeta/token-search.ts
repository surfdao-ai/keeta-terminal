/**
 * Find any token on the Keeta network for the Trade page's swap card.
 *
 * "Any token" spans three populations that no single source covers:
 *
 *   - FX stable pegs and bare fiat references (KUSD, KBUSD, KEUR, USD, …) —
 *     these live only in the network's currencyMap, which no search endpoint
 *     indexes.
 *   - Tokens KeeSpecs knows about: KTA, USDC, EURC, CBBTC and the community
 *     tokens created on AlpacaDEX and elsewhere. KeeSpecs' free search covers
 *     these — but sparsely, so it is one source, not the only one.
 *   - Tokens this wallet created on KTerminal — recorded per owner when it
 *     launched them, and not in any directory.
 *
 * Plus the wallet's own balances, so "the token I actually hold" is always a
 * first hit. A raw `keeta_` address is always accepted directly.
 *
 * Sources are merged, de-duplicated by address, and ranked: the currency map
 * (the real, official pegs) beats KeeSpecs' free directory, KeeSpecs beats a
 * balance-only row, and official rows beat impostor rows of the same token.
 */
import { currencyEntries, type CurrencyEntry } from './currencies';
import { getTokenInfo } from './network';
import { listLaunches } from '../agent/safety';
import type { LaunchRecord } from './trade-types';

/** One search hit, in display units (the amount the user will type). */
export interface TokenCandidate {
  symbol: string;
  name: string;
  address: string;
  decimals: number;
  /** True for the official/peg row when a look-alike impostor also matched. */
  official: boolean;
  /** Where it was found, for a small badge: currencyMap | kterminal | wallet | keespecs. */
  source: 'currencyMap' | 'kterminal' | 'wallet' | 'keespecs';
  /** The wallet's display balance, when it holds the token. */
  balance: string | null;
}

const KEESPECS_SEARCH = 'https://keespecs.xyz/api/token/search';
const MAX_RESULTS = 8;

interface KeeSpecsCandidate {
  address?: string;
  name?: string;
  code?: string;
  decimals?: number | null;
  isOfficial?: boolean;
}

interface BalanceInput {
  token: string;
  display: string;
  decimals?: number | null;
}

interface SearchInput {
  query: string;
  owner: string;
  balances: BalanceInput[];
}

/** A KeeSpecs candidate → a display candidate. Null when it has no address. */
function fromKeeSpecs(c: KeeSpecsCandidate): TokenCandidate | null {
  if (!c.address) return null;
  return {
    symbol: (c.code ?? c.name ?? '').toUpperCase() || c.address.slice(0, 10),
    name: c.name ?? c.code ?? '',
    address: c.address,
    decimals: c.decimals ?? 18,
    official: !!c.isOfficial,
    source: 'keespecs',
    balance: null,
  };
}

/** A currencyMap entry → a candidate. The symbol is the map key without `$`. */
function fromCurrency(e: CurrencyEntry): TokenCandidate {
  return {
    symbol: e.symbol,
    name: `Keeta ${e.symbol}`,
    address: e.address,
    // The FX stable pegs settle in 6 decimals; bare fiat is informational.
    // The quote engine reads real decimals on prepare, so a wrong guess here
    // only affects display rounding, never the signed amount.
    decimals: 6,
    official: true,
    source: 'currencyMap',
    balance: null,
  };
}

/** The currencyMap entry whose address matches, for clean labels on pastes. */
async function currencyFor(address: string): Promise<CurrencyEntry | null> {
  const needle = address.toLowerCase();
  for (const e of await currencyEntries()) {
    if (e.address.toLowerCase() === needle) return e;
  }
  return null;
}

function fromLaunch(l: LaunchRecord): TokenCandidate {
  return {
    symbol: (l.symbol || '?').toUpperCase(),
    name: l.name || l.symbol || '',
    address: l.address,
    decimals: Number.isInteger(l.decimals) ? l.decimals : 18,
    official: true,
    source: 'kterminal',
    balance: null,
  };
}

function fromBalance(b: BalanceInput): TokenCandidate {
  return {
    symbol: b.token.slice(0, 12),
    name: '',
    address: b.token,
    decimals: b.decimals ?? 18,
    official: true,
    source: 'wallet',
    balance: b.display,
  };
}

/** A well-formed Keeta address: `keeta_` + a long base58-style suffix. */
const KEETA_ADDRESS_RE = /^keeta_[a-z0-9]{48,}$/;

export async function searchTokens(input: SearchInput): Promise<TokenCandidate[]> {
  const q = input.query.trim().toLowerCase();

  // A raw, well-formed address is always tradeable, whether or not any
  // directory knows it. (A truncated or mistyped paste does not match the
  // shape, so it falls through to the text search below rather than becoming
  // a bogus "token" the swap card would trade against.)
  if (KEETA_ADDRESS_RE.test(q)) {
    const [info, cur, bal] = await Promise.all([
      getTokenInfo(q).catch(() => null),
      currencyFor(q),
      Promise.resolve(input.balances.find((b) => b.token.toLowerCase() === q)),
    ]);
    // Prefer a known symbol (chain, then the currencyMap for the pegs); only
    // fall back to the truncated address when nothing names the token.
    const symbol = (info?.symbol || cur?.symbol || '').toUpperCase() || q.slice(0, 12);
    const name = info?.name || (cur ? `Keeta ${cur.symbol}` : '');
    const decimals = info?.decimals ?? (cur ? 6 : bal?.decimals ?? 18);
    return [
      {
        symbol,
        name,
        address: q,
        decimals,
        official: true,
        source: bal ? 'wallet' : 'keespecs',
        balance: bal?.display ?? null,
      },
    ];
  }

  const seen = new Map<string, TokenCandidate>();
  const add = (c: TokenCandidate | null) => {
    if (!c || !c.address) return;
    const key = c.address.toLowerCase();
    const prev = seen.get(key);
    if (!prev) {
      seen.set(key, c);
      return;
    }
    // Keep the more authoritative row: official beats impostor, and the first
    // source (higher rank below) is preserved; merge in the balance either way.
    if (prev.balance === null && c.balance !== null) prev.balance = c.balance;
    if (!prev.official && c.official) {
      prev.official = true;
      prev.source = c.source;
      prev.decimals = c.decimals;
      if (c.symbol) prev.symbol = c.symbol;
      if (c.name) prev.name = c.name;
    }
  };

  if (q) {
    // 1) Currency map — the FX pegs and fiat, no search API covers these.
    for (const e of await currencyEntries()) {
      if (e.symbol.toLowerCase().includes(q) || `keeta ${e.symbol}`.toLowerCase().includes(q)) {
        add(fromCurrency(e));
      }
    }

    // 2) This wallet's KTerminal launches.
    for (const l of await listLaunches(input.owner).catch(() => [] as LaunchRecord[])) {
      if (l.symbol.toLowerCase().includes(q) || l.name.toLowerCase().includes(q)) {
        add(fromLaunch(l));
      }
    }

    // 3) What the wallet actually holds (fills symbol/name/decimals for bare
    //    address rows the directories do not index).
    for (const b of input.balances) {
      if (b.token.toLowerCase().includes(q)) add(fromBalance(b));
    }

    // 4) KeeSpecs free token search (community / AlpacaDEX / KTA / USDC / …).
    //    KeeSpecs does its own fuzzy matching (e.g. "alpaca" → PACA), so we
    //    trust its candidates rather than re-filtering them by substring.
    //    Best-effort: a timeout or outage never blocks the other sources.
    try {
      const res = await fetch(
        `${KEESPECS_SEARCH}?q=${encodeURIComponent(input.query.trim())}&limit=10`,
        { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(12_000) },
      );
      if (res.ok) {
        const json = (await res.json()) as { candidates?: KeeSpecsCandidate[] };
        for (const c of json.candidates ?? []) {
          add(fromKeeSpecs(c));
        }
      }
    } catch {
      /* the other sources still stand */
    }
  } else {
    // Empty query: surface what the wallet holds (most useful) plus its
    // launched tokens, so the picker is populated before typing.
    for (const b of input.balances) add(fromBalance(b));
    for (const l of await listLaunches(input.owner).catch(() => [] as LaunchRecord[])) {
      add(fromLaunch(l));
    }
  }

  // Balance-lookup rows have a placeholder symbol; enrich them from the chain
  // when the address is a real token (bounded, in parallel, cache-friendly).
  const toEnrich = [...seen.values()].filter((c) => c.source === 'wallet' && !c.name);
  await Promise.all(
    toEnrich.map(async (c) => {
      const info = await getTokenInfo(c.address).catch(() => null);
      if (!info) return;
      if (info.symbol) c.symbol = info.symbol.toUpperCase();
      c.name = info.name || '';
      if (info.decimals != null) c.decimals = info.decimals;
    }),
  );

  const all = [...seen.values()];
  // Official rows first, then by source rank, then by symbol.
  const rank = { currencyMap: 0, kterminal: 1, wallet: 2, keespecs: 3 } as const;
  all.sort((a, b) => {
    if (a.official !== b.official) return a.official ? -1 : 1;
    if (rank[a.source] !== rank[b.source]) return rank[a.source] - rank[b.source];
    return a.symbol.localeCompare(b.symbol);
  });
  return all.slice(0, MAX_RESULTS);
}
