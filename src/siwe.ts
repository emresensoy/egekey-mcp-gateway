// Copied from egekey-t3n/src/siwe.ts (same author); keep the two in step.
/**
 * The EIP-4361 (Sign-In with Ethereum) message T3N's sign-in expects, byte for byte as
 * @terminal3/t3n-sdk's own EthSign handler builds it (verified against SDK 5.47.1 on testnet).
 * The EgeKey firmware parses exactly this layout, so keep both in step.
 */
export const SIWE_DOMAIN = "localhost";
export const SIWE_URI = "https://t3n.io";
export const SIWE_TTL_MS = 5 * 60 * 1000;

export function buildSiweMessage(opts: { address: string; challenge: Uint8Array; issuedAt?: Date }): string {
  if (opts.challenge.length !== 32) throw new Error(`T3N challenge must be 32 bytes, got ${opts.challenge.length}`);
  if (!/^0x[0-9a-f]{40}$/.test(opts.address)) throw new Error("address must be 0x + 40 lowercase hex");
  const issued = opts.issuedAt ?? new Date();
  const expires = new Date(issued.getTime() + SIWE_TTL_MS);
  return [
    `${SIWE_DOMAIN} wants you to sign in with your Ethereum account:`,
    opts.address,
    "",
    "",
    `URI: ${SIWE_URI}`,
    "Version: 1",
    "Chain ID: 1",
    `Nonce: 0x${Buffer.from(opts.challenge).toString("hex")}`,
    `Issued At: ${issued.toISOString()}`,
    `Expiration Time: ${expires.toISOString()}`,
  ].join("\n");
}
