import { Keypair, StrKey, hash } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

/**
 * Signed messages as SEP-53 defines them: the ed25519 signature of
 * `SHA-256("Stellar Signed Message:\n" + message)`. The prefix keeps a signed message from ever being
 * a transaction's or an authorization entry's signature.
 */
const PREFIX = "Stellar Signed Message:\n";

/** An ed25519 signature is 64 bytes: 86 base64 characters and two of padding. */
const SIGNATURE = /^[A-Za-z0-9+/]{86}==$/;

/** The 32 bytes an account signs for `message` (UTF-8 text, or bytes as they are). */
export function signedMessageHash(message: string | Uint8Array): Buffer {
  const body = typeof message === "string" ? Buffer.from(message, "utf8") : Buffer.from(message);
  return hash(Buffer.concat([Buffer.from(PREFIX, "utf8"), body]));
}

/** Signs `message` with an account's key: the signature in base64. */
export function signMessage(keypair: Keypair, message: string | Uint8Array): string {
  return Buffer.from(keypair.sign(signedMessageHash(message))).toString("base64");
}

/** Whether `signature` (base64) is the signature of `message` by the key of the `G…` address. */
export function verifySignedMessage(
  address: string,
  message: string | Uint8Array,
  signature: string,
): boolean {
  if (!StrKey.isValidEd25519PublicKey(address) || !SIGNATURE.test(signature)) return false;
  try {
    return Keypair.fromPublicKey(address).verify(
      signedMessageHash(message),
      Buffer.from(signature, "base64"),
    );
  } catch {
    return false;
  }
}
