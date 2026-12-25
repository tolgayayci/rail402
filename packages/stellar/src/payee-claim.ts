import type { StellarNetwork } from "./networks.ts";

/**
 * A payee claim: the owner of a `payTo` account states, signed with the account's key, that one access
 * key of one facilitator settles the `upto` payments made to it. An `upto` payment carries no word about
 * who may name its amount, so without a claim the facilitator settles the first amount any caller sends.
 */
export interface PayeeClaim {
  /** The facilitator's host as the seller calls it, e.g. `mainnet.rail402.dev`. */
  readonly host: string;
  readonly network: StellarNetwork;
  /** The `payTo` account (`G…`). */
  readonly address: string;
  /** The access key's public id, the part between `r402_` and the last `_`. */
  readonly keyId: string;
  /** When it was signed: ISO 8601 in UTC with milliseconds, as `Date.toISOString` writes it. */
  readonly signedAt: string;
}

/** How long after `signedAt` a facilitator accepts a claim, in milliseconds. */
export const PAYEE_CLAIM_MAX_AGE_MS = 10 * 60_000;

/**
 * The text the account signs (SEP-53). It names everything the claim binds, so a signature given for one
 * facilitator, network, account or key is worth nothing for another.
 */
export function payeeClaimMessage(claim: PayeeClaim): string {
  return [
    "Rail402 payee claim",
    "",
    "Only the access key below may settle upto payments to this account.",
    "Signing moves no funds.",
    "",
    `Facilitator: ${claim.host}`,
    `Network: ${claim.network}`,
    `Account: ${claim.address}`,
    `Access key: ${claim.keyId}`,
    `Signed at: ${claim.signedAt}`,
  ].join("\n");
}
