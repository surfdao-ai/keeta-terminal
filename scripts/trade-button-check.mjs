/**
 * Verifies the Trade page's exact "trade" button path against the running
 * server: quickBuy (from "$KBUSD" -> "$KUSD", the same strings page.tsx sends)
 * must produce a tradeId, and prepare must return a signable intent with a
 * human route label. No signing, no execution — stops at the confirm card.
 *
 * Usage: BASE=http://localhost:3000 node scripts/trade-button-check.mjs
 */
import * as KeetaNet from '@keetanetwork/keetanet-client';

const BASE = process.env.BASE ?? 'http://localhost:3000';
let failures = 0;
const check = (label, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ' — ' + extra : ''}`);
  if (!ok) failures++;
};

const jar = new Map();
const cookie = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
const store = (res) => {
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [p] = c.split(';');
    const i = p.indexOf('=');
    jar.set(p.slice(0, i), p.slice(i + 1));
  }
};
async function req(path, init = {}) {
  const headers = new Headers(init.headers ?? {});
  if (jar.size) headers.set('cookie', cookie());
  const csrf = jar.get('kt_csrf');
  if (csrf) headers.set('x-kt-csrf', csrf);
  if (init.json !== undefined) {
    headers.set('content-type', 'application/json');
    init = { ...init, body: JSON.stringify(init.json) };
  }
  const res = await fetch(`${BASE}${path}`, { ...init, headers, redirect: 'manual' });
  store(res);
  return res;
}

// Fresh throwaway wallet.
const seed = KeetaNet.lib.Account.generateRandomSeed({ asString: true });
const account = KeetaNet.lib.Account.fromSeed(seed, 0);
const address = account.publicKeyString.get();

const nonce = await (await req('/api/auth/nonce', { method: 'POST' })).json();
const sig = await account.sign(new TextEncoder().encode(nonce.nonce).buffer);
const login = await req('/api/auth/login', {
  method: 'POST',
  json: { address, nonce: nonce.nonce, signature: Buffer.from(sig.getBuffer()).toString('base64') },
});
check('signed in', login.ok, `status ${login.status}`);

// 1. Live rails (what the Trade view renders).
const railsRes = await req('/api/rails');
const rails = await railsRes.json();
const live = (rails.directions ?? []).filter((d) => d.live);
check('rails loaded', railsRes.ok && live.length > 0, `${live.length} live directions`);

// 2. The button path: page.tsx sends `from: $${from}, token: $${to}`.
//    Use the first live direction exactly as the UI would.
if (live.length) {
  const d = live[0];
  const body = { action: 'quickBuy', from: `$${d.from}`, token: `$${d.to}`, amount: '10' };
  console.log('\nquickBuy body (exactly what the button posts):', JSON.stringify(body));
  const qb = await req('/api/tokens', { method: 'POST', json: body });
  const qbJson = await qb.json();
  check('quickBuy created a pending trade', qb.ok && qbJson.tradeId, `status ${qb.status} ${qbJson.error ?? ''}`);

  if (qbJson.tradeId) {
    const prep = await req('/api/trades/prepare', { method: 'POST', json: { tradeId: qbJson.tradeId } });
    const prepJson = await prep.json();
    if (prepJson.intent) {
      const s = prepJson.intent.summary;
      console.log('\nintent summary:', JSON.stringify(s, null, 2));
      check('prepare returned a signable intent', Boolean(prepJson.intent));
      check('intent names a route in words', s.route === 'Keeta FX anchor' || s.route === 'on-chain provider', s.route);
      check('intent resolves $ refs to keeta_ addresses', prepJson.intent.from.startsWith('keeta_') && prepJson.intent.to.startsWith('keeta_'), `${prepJson.intent.from.slice(0, 12)}… → ${prepJson.intent.to.slice(0, 12)}…`);
      check('receive amount is positive', Number(s.receive) > 0, `${s.receive} ${s.to}`);
    } else {
      check('prepare returned a signable intent', false, `noLiquidity=${prepJson.noLiquidity} ${prepJson.error ?? ''}`);
    }
  }
}

// 3. Control: a pair that is NOT live must fail gracefully (not silently).
const quiet = (rails.directions ?? []).find((d) => !d.live);
if (quiet) {
  const body = { action: 'quickBuy', from: `$${quiet.from}`, token: `$${quiet.to}`, amount: '10' };
  const qb = await req('/api/tokens', { method: 'POST', json: body });
  const qbJson = await qb.json();
  if (qbJson.tradeId) {
    const prep = await req('/api/trades/prepare', { method: 'POST', json: { tradeId: qbJson.tradeId } });
    const prepJson = await prep.json();
    check('quiet pair fails gracefully with a reason', prepJson.noLiquidity === true && /liquidity|estimate|Tradeable/i.test(prepJson.error ?? ''), prepJson.error ?? JSON.stringify(prepJson).slice(0, 120));
  } else {
    check('quiet pair fails gracefully with a reason', false, `quickBuy rejected: ${qbJson.error}`);
  }
}

// Cleanup: the throwaway wallet leaves no rows.
try {
  await req('/api/wallet', { method: 'POST', json: { action: 'delete' } });
  console.log('\ncleaned up', address.slice(0, 20) + '…');
} catch { /* disposable */ }

console.log(failures === 0 ? '\nTRADE BUTTON PATH OK' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
