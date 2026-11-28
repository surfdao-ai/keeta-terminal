'use client';

/**
 * Browser-side signing.
 *
 * The seed lives here and only here: the vault holds it encrypted, this
 * module turns it into signatures, and the signatures (never the seed) are
 * what leaves the browser.
 */
import * as KeetaNet from '@keetanetwork/keetanet-client';
import type { TradeIntent } from './trade-types';

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** A public-key-only account — no private key, just the address. */
function publicAccount(publicKeyString: string) {
  return KeetaNet.lib.Account.fromPublicKeyString(publicKeyString);
}

export function accountFromSeed(seed: string) {
  return KeetaNet.lib.Account.fromSeed(seed.trim(), 0);
}

/** Sign a login nonce with the wallet key. */
export async function signNonce(seed: string, nonce: string): Promise<string> {
  const account = accountFromSeed(seed);
  const signature = await account.sign(new TextEncoder().encode(nonce).buffer as ArrayBuffer);
  return toBase64(new Uint8Array(signature.getBuffer()));
}

/**
 * Build the swap block for an intent and sign it locally.
 *
 * This mirrors what the FX anchor does internally: a receive for the
 * liquidity provider, a tagged send of the source amount, and the provider's
 * external on the send so the provider can match it to the quote. The result
 * is a signed block — the server only forwards it to the provider.
 */
export async function signSwapBlock(intent: TradeIntent, seed: string): Promise<string> {
  const account = accountFromSeed(seed);
  // Plain try/finally instead of `await using`: the latter compiles to a
  // Symbol.asyncDispose reference, which older WebKit browsers do not have.
  const client = KeetaNet.UserClient.fromNetwork('main', account);
  try {
    const anchor = await import('@keetanetwork/anchor');
    const ExternalBuilder = anchor.lib.AnchorExternal.Builder;

    // The SDK types these as token-key accounts; a public-key account is enough.
    const provider = publicAccount(intent.providerAccount);
    const costToken = intent.costToken ? publicAccount(intent.costToken) : null;
    const requestAmount = BigInt(intent.rawAmount);
    const sendAmount = intent.affinity === 'to' ? BigInt(intent.convertedAmount) : requestAmount;
    const receiveAmount = intent.affinity === 'to' ? requestAmount : BigInt(intent.convertedAmount);
    const costAmount = BigInt(intent.costAmount);

    const builder = client.initBuilder();
    const costUsesSendToken = costAmount > 0n && costToken !== null && costToken.publicKeyString.get() === intent.from;
    if (costAmount > 0n && !costUsesSendToken && costToken) {
      builder.send(provider as never, costAmount, costToken as never);
    }
    builder.receive(provider as never, receiveAmount, publicAccount(intent.to) as never, intent.affinity === 'to');

    const externalBuilder = new ExternalBuilder().setAnchor(provider, {
      transactionId: crypto.randomUUID(),
    });
    const external = await externalBuilder.build();
    const taggedSendAmount = costUsesSendToken ? sendAmount + costAmount : sendAmount;
    builder.send(provider as never, taggedSendAmount, publicAccount(intent.from) as never, external);

    const blocks = await builder.computeBlocks();
    if (blocks.blocks.length !== 1) {
      throw new Error('Building the swap produced more than one block.');
    }
    return toBase64(new Uint8Array(blocks.blocks[0].toBytes()));
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

/**
 * Build and sign the block for an x402 data payment.
 *
 * A data payment is a plain Keeta send: `amountBase` of `usdc` to `payTo`.
 * The result is the block as the PAYMENT-SIGNATURE header needs it inside
 * its JSON: base64 of the (signed) block bytes. The merchant's facilitator
 * verifies and settles it; we only ever return the block to our own server.
 */
export async function signPaymentBlock(
  payTo: string,
  amountBase: string,
  usdc: string,
  seed: string,
): Promise<string> {
  const account = accountFromSeed(seed);
  const client = KeetaNet.UserClient.fromNetwork('main', account);
  try {
    const builder = client.initBuilder();
    builder.send(
      publicAccount(payTo) as never,
      BigInt(amountBase),
      publicAccount(usdc) as never,
    );
    const computed = await builder.computeBlocks();
    const block = computed.blocks[0];
    if (!block) throw new Error('Building the payment produced no block.');
    // toBytes(true) = include the signature — that is what the facilitator
    // verifies. Mirrors @x402/keeta's computePaymentBlock encoding.
    return toBase64(new Uint8Array(block.toBytes(true)));
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

/** Display amount → raw integer (decimals applied). No server module needed. */
function displayToRaw(display: string, decimals: number): bigint {
  const clean = display.replace(/[,_\s]/g, '');
  if (!/^\d+(\.\d+)?$/.test(clean)) throw new Error(`Invalid amount: ${display}`);
  const [whole, frac = ''] = clean.split('.');
  const fracPadded = frac.padEnd(decimals, '0').slice(0, decimals);
  return BigInt(whole || '0') * 10n ** BigInt(decimals) + BigInt(fracPadded || '0');
}

export interface TokenAdminOp {
  /** The token address being administered (the block account). */
  token: string;
  decimals: number;
  kind: 'mint' | 'burn' | 'updateInfo' | 'send' | 'grant';
  /** mint/burn/send: display amount. */
  amount?: string;
  /** send: the recipient address. */
  to?: string;
  /** updateInfo: the full new info (SET_INFO overwrites, so all fields). */
  name?: string;
  description?: string;
  metadata?: string;
  /** updateInfo: the token's current default permission flags (preserved). */
  defaultFlags?: string[];
  /** grant: the account to grant/revoke, the flags, and the method. */
  principal?: string;
  flags?: string[];
  method?: 'set' | 'add' | 'remove';
}

/**
 * Build, sign and publish a token-administration block from the browser.
 *
 * The block lives on the *token* account (not the wallet), so the creator's
 * key signs it as the token's owner/admin. Authorization against the ACL is
 * enforced by the network at publish — this only assembles and signs. The seed
 * stays in the browser; the signed block is what goes out.
 */
export async function signAndPublishTokenAdmin(
  op: TokenAdminOp,
  seed: string,
): Promise<{ block: string }> {
  const account = accountFromSeed(seed);
  const client = KeetaNet.UserClient.fromNetwork('main', account);
  try {
    const token = publicAccount(op.token);
    if (!token.isToken()) {
      throw new Error('That address is not a token account.');
    }
    const builder = client.initBuilder();

    switch (op.kind) {
      case 'mint': {
        builder.modifyTokenSupply(displayToRaw(op.amount ?? '0', op.decimals), {
          account: token,
        });
        break;
      }
      case 'burn': {
        builder.modifyTokenSupply(-displayToRaw(op.amount ?? '0', op.decimals), {
          account: token,
        });
        break;
      }
      case 'send': {
        if (!op.to) throw new Error('A recipient address is required.');
        builder.send(
          publicAccount(op.to),
          displayToRaw(op.amount ?? '0', op.decimals),
          token,
          undefined,
          { account: token },
        );
        break;
      }
      case 'updateInfo': {
        // SET_INFO on an identifier must carry a default permission, so the
        // current one is preserved (defaultFlags) rather than dropped.
        const flags = op.defaultFlags?.length ? op.defaultFlags : ['ACCESS'];
        builder.setInfo(
          {
            name: op.name ?? '',
            description: op.description ?? '',
            metadata:
              op.metadata ??
              toBase64(new TextEncoder().encode(JSON.stringify({ decimalPlaces: op.decimals }))),
            defaultPermission: new KeetaNet.lib.Permissions(flags as never, []),
          } as never,
          { account: token },
        );
        break;
      }
      case 'grant': {
        if (!op.principal) throw new Error('A principal address is required.');
        const method =
          op.method === 'add'
            ? KeetaNet.lib.Block.AdjustMethod.ADD
            : op.method === 'remove'
              ? KeetaNet.lib.Block.AdjustMethod.SUBTRACT
              : KeetaNet.lib.Block.AdjustMethod.SET;
        builder.updatePermissions(
          publicAccount(op.principal),
          new KeetaNet.lib.Permissions((op.flags?.length ? op.flags : ['ADMIN']) as never, []),
          token,
          method,
          { account: token },
        );
        break;
      }
      default:
        throw new Error('Unknown token operation.');
    }

    const { blocks } = await builder.computeBlocks();
    if (blocks.length !== 1 || !blocks[0].account.comparePublicKey(token)) {
      throw new Error('The operation did not produce a single block on the token account.');
    }
    await client.transmit(blocks);
    return { block: toBase64(new Uint8Array(blocks[0].toBytes())) };
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

export interface LaunchSpec {
  name: string;
  symbol: string;
  description: string;
  supply: string;
  decimals: number;
  /** Optional logo / icon URL, stored in the token's on-chain metadata. */
  logoUri?: string;
}

/**
 * Build and sign a native token launch (CREATE_IDENTIFIER + supply + info).
 *
 * The blocks are published from the browser too — the Keeta node allows
 * cross-origin writes, so no key has to travel.
 */
export async function signAndPublishTokenLaunch(
  spec: LaunchSpec,
  seed: string,
): Promise<{ address: string; block: string }> {
  const account = accountFromSeed(seed);
  const client = KeetaNet.UserClient.fromNetwork('main', account);
  try {
    const builder = client.initBuilder();

    // 1. create the token identifier natively (no contract)
    const token = builder.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);

    // 2. computing resolves the pending identifier into a real token account
    await client.computeBuilderBlocks(builder);

    // 3. mint the initial supply to the creator
    const rawSupply = BigInt(Math.floor(Number(spec.supply) * 10 ** spec.decimals));
    builder.modifyTokenSupply(rawSupply, { account: token.account });

    // 4. attributes + metadata (decimalPlaces drives display math). The on-chain
    //    `name` is what every client shows as the *symbol* (see getTokenInfo),
    //    so it must be the ticker, not the display name — matching launchToken.
    builder.setInfo({
      name: spec.symbol,
      description: spec.description || spec.name,
      // TextEncoder + toBase64 instead of Buffer: this runs in the browser,
      // where Buffer is not polyfilled.
      metadata: toBase64(
        new TextEncoder().encode(
          JSON.stringify({
            decimalPlaces: spec.decimals,
            ...(spec.logoUri ? { logoUri: spec.logoUri } : {}),
          }),
        ),
      ),
      defaultPermission: new KeetaNet.lib.Permissions(['ACCESS'], []),
    } as never,
    // The builder's default account is the creator (a key-pair account), not
    // the token. Without this, SET_INFO targets the creator and the block
    // fails validation: "Non-Identifier accounts cannot have default
    // permissions". (tokens.ts does the same for the server-side launch.)
    { account: token.account },
    );

    const blocks = await builder.computeBlocks();
    const signed = blocks.blocks[blocks.blocks.length - 1];
    await client.transmit(blocks.blocks);

    return {
      address: token.account.publicKeyString.get(),
      block: toBase64(new Uint8Array(signed.toBytes())),
    };
  } finally {
    await client.destroy().catch(() => undefined);
  }
}
