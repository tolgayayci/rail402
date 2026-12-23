import type { x402ResourceServer } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import {
  inspectExactTransaction,
  isStellarNetwork,
  networkPassphrase,
  payerAuthorization,
} from "@rail402.dev/stellar";
import { accountOrContractOf, decodeAuthorizationEntry } from "@rail402.dev/upto";
import { xdr } from "@stellar/stellar-sdk";
import { sellerCodes } from "./codes.ts";

/**
 * Remembers which payments a seller is working on. `acquire` returns true when `key` was free, or its
 * lock had expired, and is now held by `owner` for `ttlMs`; it must be one atomic step. `release` frees
 * the key only while `owner` still holds it. A shared implementation (a database row, a Redis
 * `SET NX PX`) extends the guarantee across replicas.
 */
export interface PaymentLocks {
  acquire(key: string, owner: string, ttlMs: number): boolean | Promise<boolean>;
  release(key: string, owner: string): void | Promise<void>;
}

/** How often expired locks are swept out of an in-process memory. */
const SWEEP_MS = 30_000;

/** Locks of one process. */
export class MemoryPaymentLocks implements PaymentLocks {
  private readonly held = new Map<string, { readonly owner: string; readonly expiresAt: number }>();
  private nextSweep = 0;

  acquire(key: string, owner: string, ttlMs: number): boolean {
    const now = Date.now();
    if (now >= this.nextSweep) {
      for (const [known, lock] of this.held) if (lock.expiresAt <= now) this.held.delete(known);
      this.nextSweep = now + SWEEP_MS;
    }
    const lock = this.held.get(key);
    if (lock !== undefined && lock.expiresAt > now) return false;
    this.held.set(key, { owner, expiresAt: now + ttlMs });
    return true;
  }

  release(key: string, owner: string): void {
    if (this.held.get(key)?.owner === owner) this.held.delete(key);
  }
}

export interface PaymentLockOptions {
  /**
   * Defaults to the locks of this process. Pass one shared implementation when several replicas, or
   * several resource servers with the same recipient, asset and amount, can receive the same payment.
   */
  readonly locks?: PaymentLocks;
  /** Called for every refused copy, e.g. to log it. */
  readonly onRefused?: (event: { readonly network: string; readonly payer: string }) => void;
}

/** Refusals of a payment that already settled: the facilitator's, and `withSettleDedupe`'s. */
const SETTLED_BEFORE: ReadonlySet<string> = new Set(["duplicate_settlement", "seller_settlement_repeat"]);

/** Kept beyond the payment's own validity, for a settlement that is still being confirmed. */
const LOCK_MARGIN_MS = 60_000;

/**
 * Makes a resource server do the work of a payment once. In the default `authorization` flow the handler
 * runs before the payment settles, so copies of one payment sent together all pass verification and each
 * would run it, though only one is paid. With the lock the first verified copy runs, and the others are
 * refused with 402 (`seller_payment_in_progress`) before the handler.
 *
 * A payment is identified by its payer and authorization nonce, not by its bytes: the same signed
 * authorization in another envelope is the same payment. A verified payment whose authorization this version
 * cannot read is identified by its payload instead. Only a payment the facilitator verified takes
 * the lock, so a forged copy cannot keep the buyer out. The lock is freed when the handler or the
 * settlement fails, so the buyer can send the same payment again. After a successful settlement, or when
 * the payment turns out to have settled before, it is kept until the payment has expired, for copies whose
 * verification was still under way. When `locks`
 * fails, the request is refused.
 *
 * It complements `withSettleDedupe`, which keeps a settled payment from being served twice. The `upfront`
 * flow settles before the handler and does not need it. Payments on networks other than Stellar pass
 * through unlocked.
 *
 * @returns The same resource server
 */
export function withPaymentLock<T extends x402ResourceServer>(
  server: T,
  options: PaymentLockOptions = {},
): T {
  const locks = options.locks ?? new MemoryPaymentLocks();
  // The lock each request holds, by the payment object the resource server passes to every hook.
  const holding = new WeakMap<object, { readonly key: string; readonly owner: string }>();
  const free = async (context: {
    readonly paymentPayload: object;
    readonly error?: unknown;
  }): Promise<void> => {
    const { paymentPayload } = context;
    // Already settled and answered elsewhere: another copy can only be refused, so its handler need not run.
    if (SETTLED_BEFORE.has(reasonOf(context.error) ?? "")) return;
    const lock = holding.get(paymentPayload);
    if (lock === undefined) return;
    holding.delete(paymentPayload);
    await locks.release(lock.key, lock.owner);
  };
  server.onAfterVerify(async ({ paymentPayload, requirements, result }) => {
    if (!result.isValid) return;
    const { network, maxTimeoutSeconds } = requirements;
    if (!isStellarNetwork(network)) return;
    // The facilitator accepted it, so it must be locked even in a form this version cannot read: then
    // by its own bytes, which still stops plain copies.
    const authorization = authorizationOf(paymentPayload, requirements);
    const payer = authorization?.payer ?? "unknown";
    const key = `${network}:${
      authorization === undefined
        ? `sha256:${await digestOf(paymentPayload.payload)}`
        : `${payer}:${authorization.nonce}`
    }`;
    const owner = crypto.randomUUID();
    let acquired = false;
    try {
      acquired = await locks.acquire(key, owner, maxTimeoutSeconds * 1_000 + LOCK_MARGIN_MS);
    } catch {
      // The resource server ignores an error thrown here and would run the handler: refuse instead.
    }
    if (acquired) {
      holding.set(paymentPayload, { key, owner });
      return;
    }
    options.onRefused?.({ network, payer });
    return {
      abort: true,
      reason: "seller_payment_in_progress",
      message: sellerCodes.seller_payment_in_progress.reason,
    };
  });
  server.onVerifiedPaymentCanceled(free);
  server.onSettleFailure(free);
  return server;
}

/** The settle error's reason code, when the resource server passes a settle error. */
function reasonOf(error: unknown): string | undefined {
  const reason = (error as { errorReason?: unknown } | null | undefined)?.errorReason;
  return typeof reason === "string" ? reason : undefined;
}

/** The SHA-256 of what a payment signs, in hex. */
export async function digestOf(payload: PaymentPayload["payload"]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** The payer and nonce of the authorization a Stellar payment carries, if it decodes. */
function authorizationOf(
  { payload }: { readonly payload: PaymentPayload["payload"] },
  { network, scheme }: Pick<PaymentRequirements, "network" | "scheme">,
): { readonly payer: string; readonly nonce: string } | undefined {
  if (!isStellarNetwork(network)) return undefined;
  const signed = payload as { transaction?: unknown; authorization?: unknown } | undefined;
  try {
    if (scheme === "exact") {
      const inspection = inspectExactTransaction(signed?.transaction, networkPassphrase(network));
      if (!inspection.ok) return undefined;
      const nonce = payerAuthorization(inspection.transfer)?.nonce;
      return nonce === undefined ? undefined : { payer: inspection.transfer.from, nonce: nonce.toString() };
    }
    if (scheme === "upto" && typeof signed?.authorization === "string") {
      const credential = decodeAuthorizationEntry(signed.authorization).credentials();
      const credentials =
        credential.switch() === xdr.SorobanCredentialsType.sorobanCredentialsAddressV2()
          ? credential.addressV2()
          : credential.address();
      const payer = accountOrContractOf(xdr.ScVal.scvAddress(credentials.address()));
      return payer === undefined ? undefined : { payer, nonce: credentials.nonce().toString() };
    }
  } catch {
    // It does not decode: the facilitator refuses it.
  }
  return undefined;
}
