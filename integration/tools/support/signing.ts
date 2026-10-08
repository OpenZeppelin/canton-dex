import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";

export interface KeyPair {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
}

export interface Signed {
  preparationId: string;
  signature: string;
}

/** The same curve and canonical public-key format used by the trader wallet. */
export function secp256k1KeyPair(): KeyPair {
  return generateKeyPairSync("ec", { namedCurve: "secp256k1" });
}

export function publicKey(key: KeyPair): string {
  return key.publicKey
    .export({ type: "spki", format: "der" })
    .toString("base64");
}

export function walletSignature(key: KeyPair, bytes: Buffer): string {
  return sign("sha256", bytes, {
    key: key.privateKey,
    dsaEncoding: "der",
  }).toString("base64");
}

export function signature(
  key: KeyPair,
  prepared: {
    preparationId: string;
    preparedTransactionHash: string;
    hashEncoding?: string;
  },
): Signed {
  if (prepared.hashEncoding !== undefined && prepared.hashEncoding !== "base64")
    throw new Error("Expected a base64 transaction hash");
  const hash = Buffer.from(prepared.preparedTransactionHash, "base64");
  if (hash.length !== 32)
    throw new Error("Expected a 32-byte transaction hash");
  return {
    preparationId: prepared.preparationId,
    signature: walletSignature(key, hash),
  };
}

export function partySignature(
  key: KeyPair,
  party: { preparationId: string; multiHash: string | null },
): Signed {
  if (party.multiHash === null)
    throw new Error("External party has no topology multihash");
  const hash = Buffer.from(party.multiHash, "base64");
  if (hash.length !== 34)
    throw new Error("Expected a 34-byte topology multihash");
  return {
    preparationId: party.preparationId,
    signature: walletSignature(key, hash),
  };
}

export function wrongWalletSignature(
  prepared: Parameters<typeof signature>[1],
): Signed {
  return signature(secp256k1KeyPair(), prepared);
}

/** Used only for the owner-only state passed between restart phases. */
export function serializeKey(key: KeyPair): string {
  return key.privateKey
    .export({ type: "pkcs8", format: "der" })
    .toString("base64");
}

export function restoreKey(encoded: string): KeyPair {
  const privateKey = createPrivateKey({
    key: Buffer.from(encoded, "base64"),
    type: "pkcs8",
    format: "der",
  });
  return { privateKey, publicKey: createPublicKey(privateKey) };
}
