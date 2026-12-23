/**
 * A limit on the payments this seller asks its facilitator about. Anyone can copy a payment-shaped header
 * from a 402, and each one makes the seller call the facilitator, which limits the seller by its address:
 * without a limit here, one client could use up what paying buyers need.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { RequestHandler, Response } from "express";
import type { BeforeVerifyHook } from "@x402/core/server";

export interface PaymentLimits {
  /** Payments from one client per minute. */
  readonly perClient: number;
  /** Payments from all clients per minute; keep it well under the facilitator's limit for one address. */
  readonly global: number;
}

const WINDOW_MS = 60_000;

/** Counts payments in one-minute windows, per client address and together. For one process. */
export function paymentLimits(limits: PaymentLimits, now: () => number = Date.now) {
  const requests = new AsyncLocalStorage<{ client: string; response: Response }>();
  const counts = new Map<string, number>();
  let started = now();
  let total = 0;

  /** Seconds until a payment from `client` may be tried again; 0 when it is counted and may go ahead. */
  const admit = (client: string): number => {
    if (now() - started >= WINDOW_MS) {
      started = now();
      total = 0;
      counts.clear();
    }
    const count = counts.get(client) ?? 0;
    if (count >= limits.perClient || total >= limits.global)
      return Math.max(1, Math.ceil((started + WINDOW_MS - now()) / 1_000));
    counts.set(client, count + 1);
    total += 1;
    return 0;
  };

  /** Mount before the payment middleware: remembers which client each request comes from. */
  const track: RequestHandler = (req, res, next) => {
    requests.run({ client: clientOf(req.ip ?? ""), response: res }, next);
  };

  /** The resource server's hook, called for a well-formed payment before the facilitator is asked. */
  const beforeVerify: BeforeVerifyHook = () => {
    const request = requests.getStore();
    const wait = admit(request?.client ?? "");
    if (wait === 0) return Promise.resolve();
    request?.response.setHeader("retry-after", String(wait));
    return Promise.resolve({
      abort: true as const,
      reason: "rate_limited",
      message: `Too many paid requests; retry in ${String(wait)} seconds.`,
    });
  };

  return { admit, track, beforeVerify };
}

/** An IPv4 address, or the first half of an IPv6 address: one subscriber usually holds all of it. */
function clientOf(address: string): string {
  const mapped = /^::ffff:([0-9.]+)$/i.exec(address);
  if (mapped !== null) return mapped[1] ?? address;
  if (!address.includes(":")) return address;
  const [head = "", tail] = address.split("::");
  const groups = head === "" ? [] : head.split(":");
  const rest = tail === undefined || tail === "" ? [] : tail.split(":");
  const zeros = Array<string>(Math.max(0, 8 - groups.length - rest.length)).fill("0");
  return [...groups, ...(tail === undefined ? [] : zeros), ...rest].slice(0, 4).join(":");
}
