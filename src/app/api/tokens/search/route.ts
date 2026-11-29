import { NextResponse } from 'next/server';
import { guardRead, ownerOf } from '@/lib/auth/guard';
import { readPublicBalances } from '@/lib/keeta/public-reads';
import { searchTokens, type TokenCandidate } from '@/lib/keeta/token-search';

/**
 * GET /api/tokens/search?q=<symbol|name|keeta_address>
 *
 * The swap card's token picker. Returns candidate tokens the wallet can pick
 * as either side of a swap: FX stable pegs, the wallet's KTerminal launches,
 * what it holds, and whatever KeeSpecs indexes (community / AlpacaDEX / KTA /
 * USDC …). A raw `keeta_` address always resolves to exactly itself.
 *
 * The response also carries the wallet's full balance list, so the picker can
 * show holdings without a second round-trip.
 */
export async function GET(req: Request) {
  const { session, error } = await guardRead(req);
  if (error) return error;
  const owner = ownerOf(session);

  const url = new URL(req.url);
  // A keeta_ address is 67 chars, so no short cap: a pasted address must reach
  // the resolver intact, or the swap would trade against a truncated address.
  const query = (url.searchParams.get('q') ?? '').slice(0, 128);

  // Balances drive both the search and the picker's "you hold" hints.
  const balances = (await readPublicBalances(session.address).catch(() => null)) ?? [];
  const balInput = balances
    .filter((b) => b.display !== '0')
    .map((b) => ({ token: b.token, display: b.display, decimals: b.decimals }));

  const candidates = await searchTokens({ query, owner, balances: balInput });

  return NextResponse.json({
    candidates: candidates as TokenCandidate[],
    balances: balances.map((b) => ({
      token: b.token,
      display: b.display,
      decimals: b.decimals,
    })),
  });
}
