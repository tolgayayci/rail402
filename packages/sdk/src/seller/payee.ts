import {
  PUBNET,
  isStellarNetwork,
  payeeClaimMessage,
  type PayeeClaim,
  type StellarNetwork,
} from "@rail402.dev/stellar";
import { sellerError } from "./codes.ts";

/**
 * Claiming a `payTo` account for an access key. An `upto` payment does not say who may name its amount,
 * so the facilitator settles the first amount any caller sends. Once the account's owner has signed a
 * claim, the facilitator settles `upto` payments to it for that access key only.
 */

export { payeeClaimMessage, type PayeeClaim } from "@rail402.dev/stellar";

export interface ClaimPayeeOptions {
  /** The facilitator the seller settles through, e.g. `https://mainnet.rail402.dev`. */
  readonly facilitatorUrl: string;
  readonly network: StellarNetwork;
  /** The access key the seller settles with. */
  readonly apiKey: string;
  /** The `payTo` account (`G…`). */
  readonly address: string;
  /** Signs the claim's text with the account's own key as SEP-53 defines it; returns base64. */
  readonly signMessage: (message: string) => string | Promise<string>;
  readonly signal?: AbortSignal;
  /** Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** The claim a facilitator stored. */
export interface ClaimedPayee extends PayeeClaim {
  /** Whether another access key held the account before. */
  readonly movedFromAnotherKey: boolean;
}

const KEY = /^r402_([a-z0-9][a-z0-9-]{2,31})_[A-Za-z0-9_-]{43}$/;

/**
 * Signs a claim for `address` and sends it. Throws `seller_payee_claim_refused` with the facilitator's
 * reason and code, or `seller_facilitator_unreachable` when it can be tried again. The account's key signs
 * locally and is never sent.
 */
export async function claimPayee(options: ClaimPayeeOptions): Promise<ClaimedPayee> {
  if (!isStellarNetwork(options.network)) throw sellerError("seller_network_unsupported");
  const keyId = KEY.exec(options.apiKey)?.[1];
  if (keyId === undefined)
    throw sellerError("seller_payee_claim_refused", "The access key does not look like r402_<id>_<secret>.");
  const base = new URL(options.facilitatorUrl);
  if (options.network === PUBNET && base.protocol !== "https:")
    throw sellerError("seller_endpoint_invalid", "The facilitator's URL must be https on pubnet.");
  const claim: PayeeClaim = {
    host: base.host,
    network: options.network,
    address: options.address,
    keyId,
    signedAt: new Date().toISOString(),
  };
  const signature = await options.signMessage(payeeClaimMessage(claim));
  const fetchFn = options.fetch ?? fetch;
  let response: Response;
  let body: unknown;
  try {
    response = await fetchFn(new URL("/keys/payees", base), {
      method: "POST",
      // The key goes to the facilitator named, nowhere else.
      redirect: "error",
      headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
      body: JSON.stringify({
        network: claim.network,
        address: claim.address,
        signedAt: claim.signedAt,
        signature,
      }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    body = await response.json().catch(() => undefined);
  } catch {
    throw sellerError("seller_facilitator_unreachable");
  }
  if (!response.ok) {
    const error = (body as { error?: { code?: unknown; reason?: unknown } } | undefined)?.error;
    const details = {
      status: response.status,
      ...(typeof error?.code === "string" ? { facilitatorCode: error.code } : {}),
    };
    const reason = typeof error?.reason === "string" ? error.reason : undefined;
    if (response.status === 429 || response.status >= 500)
      throw sellerError("seller_facilitator_unreachable", reason, details);
    throw sellerError(
      "seller_payee_claim_refused",
      response.status === 404 ? "This facilitator does not take payee claims." : reason,
      details,
    );
  }
  return {
    ...claim,
    movedFromAnotherKey:
      (body as { movedFromAnotherKey?: unknown } | undefined)?.movedFromAnotherKey === true,
  };
}
