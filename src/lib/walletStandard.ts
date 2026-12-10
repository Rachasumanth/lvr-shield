// Browser-only helpers for the Wallet Standard (https://github.com/wallet-standard/wallet-standard).
// Phantom, Solflare, Backpack and others register themselves here; no per-wallet adapter packages are needed.
// Never import this from server code. Nothing here touches `window` at module load.
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { StandardConnect, StandardDisconnect, StandardEvents, type StandardConnectFeature, type StandardDisconnectFeature, type StandardEventsFeature } from "@wallet-standard/features";
import { SolanaSignAndSendTransaction, type SolanaSignAndSendTransactionFeature } from "@solana/wallet-standard-features";

export const SOLANA_CHAIN = "solana:mainnet";

export type SolanaWallet = Wallet;

/** Wallets that speak Solana and can connect and sign. `signAndSend` says whether the guarded send is possible. */
export function listSolanaWallets(): Wallet[] {
  return getWallets()
    .get()
    .filter((w) => w.chains.some((c) => c.startsWith("solana:")) && StandardConnect in w.features);
}

export const supportsSignAndSend = (w: Wallet) => SolanaSignAndSendTransaction in w.features;

export function subscribeWallets(onChange: () => void): () => void {
  const api = getWallets();
  const off1 = api.on("register", onChange);
  const off2 = api.on("unregister", onChange);
  return () => {
    off1();
    off2();
  };
}

/** Ask the wallet for accounts. `silent` only returns already-authorized accounts and never opens a prompt. */
export async function connectWallet(w: Wallet, silent: boolean): Promise<readonly WalletAccount[]> {
  const f = (w.features as Partial<StandardConnectFeature>)[StandardConnect];
  if (!f) throw new Error(`${w.name} does not support connecting`);
  const { accounts } = await f.connect({ silent });
  return accounts.length ? accounts : w.accounts;
}

export async function disconnectWallet(w: Wallet): Promise<void> {
  const f = (w.features as Partial<StandardDisconnectFeature>)[StandardDisconnect];
  if (f) await f.disconnect();
}

/** Subscribe to account changes (user switches account or disconnects inside the wallet). */
export function onWalletChange(w: Wallet, cb: (accounts: readonly WalletAccount[]) => void): () => void {
  const f = (w.features as Partial<StandardEventsFeature>)[StandardEvents];
  if (!f) return () => {};
  return f.on("change", (p) => {
    if (p.accounts) cb(p.accounts);
  });
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function toBase58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b === 0) s = "1" + s;
    else break;
  }
  return s;
}

export const base64ToBytes = (b64: string): Uint8Array => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

/**
 * Hand the serialized transaction to the user's wallet, which shows it, signs it and submits it itself.
 * No signed transaction ever passes through our server. Returns the base58 transaction signature.
 */
export async function signAndSend(w: Wallet, account: WalletAccount, tx: Uint8Array): Promise<string> {
  const f = (w.features as Partial<SolanaSignAndSendTransactionFeature>)[SolanaSignAndSendTransaction];
  if (!f) throw new Error(`${w.name} does not support signAndSendTransaction`);
  const [out] = await f.signAndSendTransaction({ account, chain: SOLANA_CHAIN, transaction: tx, options: { commitment: "confirmed" } });
  return toBase58(out.signature);
}

export const INSTALL_LINKS: { name: string; url: string }[] = [
  { name: "Phantom", url: "https://phantom.app/download" },
  { name: "Solflare", url: "https://solflare.com/download" },
];
