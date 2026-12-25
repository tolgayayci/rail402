import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { StrKey } from "@stellar/stellar-sdk";
import { httpError, payeeClaimError, toErrorBody, type Rail402Error } from "@rail402.dev/errors";
import type { Logger } from "@rail402.dev/facilitator";
import {
  PAYEE_CLAIM_MAX_AGE_MS,
  isStellarNetwork,
  payeeClaimMessage,
  verifySignedMessage,
  type StellarNetwork,
} from "@rail402.dev/stellar";
import type { PayeeClaimOutcome, PayeeClaimRow } from "@rail402.dev/store-postgres";
import { presentedKey, type AccessKeyRecord, type AccessKeys } from "./access.ts";

/**
 * Payee claims: the owner of a `payTo` account names the access key that settles its `upto` payments,
 * with one signature by the account's own key. An `upto` payload does not say who may name its amount,
 * so without a claim the first caller does. A claim follows the key's id, so a renewed key keeps it, and
 * the account's owner can sign again at any time to move it to another key.
 */

/** Where claims are served. */
export const PAYEES_PATH = "/keys/payees";
/** Accounts one key may hold per network. */
export const MAX_PAYEES_PER_KEY = 20;
/** Claim requests per minute from one key. */
export const PAYEE_REQUESTS_PER_MINUTE = 10;
/** How far ahead of the service's clock a claim may be signed. */
const CLOCK_SKEW_MS = 60_000;
/** Longest request body read. */
const MAX_BODY_BYTES = 4_096;

/** Where claims are kept: `PostgresPayeeClaims` in the service. */
export interface PayeeClaimStore {
  holder(network: string, address: string): Promise<string | undefined>;
  list(keyId: string): Promise<PayeeClaimRow[]>;
  claim(claim: PayeeClaimRow, limits: { readonly maxPerKey: number }): Promise<PayeeClaimOutcome>;
  release(network: string, address: string, keyId: string): Promise<boolean>;
}

/** What an account's own key can do alone, from its ledger entry. */
export interface AccountControl {
  /** Weight of the account's own (master) key. */
  readonly masterWeight: number;
  /** The weight a payment needs. */
  readonly mediumThreshold: number;
}

/** The claims a service keeps, and how it reads the accounts they are for. */
export interface PayeeClaims {
  /** The store for a network's requests: each network's settlements use their own connections. */
  store(network: string): PayeeClaimStore;
  /** An account's signing setup, or undefined when the account does not exist. */
  accountControl(network: StellarNetwork, address: string): Promise<AccountControl | undefined>;
}

export interface PayeeDependencies {
  readonly claims: PayeeClaims;
  readonly accessKeys: AccessKeys;
  readonly log: Logger;
  readonly networks: ReadonlySet<string>;
  /** The network a request's host is scoped to; undefined for a host that serves every network. */
  readonly scopedNetwork: (c: Context) => string | undefined;
  /** The service's public hosts; empty when none are configured. */
  readonly publicHosts: ReadonlySet<string>;
  /** Seconds this key waits before another claim request (0 = go). */
  readonly wait: (keyId: string) => Promise<number>;
  readonly now?: () => number;
}

const claimRequest = z
  .object({
    network: z.string(),
    address: z.string().max(100),
    signedAt: z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
    signature: z.string().max(200),
  })
  .strict();

export function payeeRoutes(deps: PayeeDependencies): Hono {
  const { claims, accessKeys, log } = deps;
  const now = deps.now ?? Date.now;
  const app = new Hono();

  const refuse = (c: Context, error: Rail402Error, retryAfter?: number) => {
    c.header("Cache-Control", "no-store");
    if (retryAfter !== undefined) c.header("Retry-After", String(retryAfter));
    return c.json(toErrorBody(error), error.status as 400);
  };
  const unavailable = (c: Context, error: unknown, what: string) => {
    log.error({ err: error }, `payee claims: ${what}`);
    return refuse(c, httpError("service_unavailable"), 5);
  };

  /** The payment key of a request on `network`, within its limit; else the refusal. */
  const caller = async (c: Context, network: string): Promise<AccessKeyRecord | Response> => {
    const scoped = deps.scopedNetwork(c);
    if (!isStellarNetwork(network) || !deps.networks.has(network) || (scoped ?? network) !== network)
      return refuse(c, httpError("bad_request", { reason: "This host does not serve that network." }));
    const decision = accessKeys.decide(
      presentedKey(c.req.header("authorization"), c.req.header("x-api-key")),
      network,
      true,
    );
    if (decision.kind === "public") return refuse(c, httpError("unauthorized"));
    if (decision.kind !== "served") return refuse(c, httpError(decision.kind, { reason: decision.reason }));
    const wait = await deps.wait(decision.record.id);
    return wait > 0 ? refuse(c, httpError("rate_limited"), wait) : decision.record;
  };

  /** The host the caller addressed, as the claim must name it. */
  const hostOf = (c: Context): string | undefined => {
    const host = (c.req.header("host") ?? "").toLowerCase();
    if (host === "") return undefined;
    if (deps.publicHosts.size === 0) return host;
    // A host the operator did not name is never taken from the request: someone relaying a signature
    // given to another service would name that one.
    const bare = host.replace(/:\d+$/, "");
    return deps.publicHosts.has(host) ? host : deps.publicHosts.has(bare) ? bare : undefined;
  };

  /** The key's claims, on the host's network or on every network. */
  app.get("/", async (c) => {
    const record = accessKeys.holder(presentedKey(c.req.header("authorization"), c.req.header("x-api-key")));
    if (record === undefined) return refuse(c, httpError("unauthorized"));
    const wait = await deps.wait(record.id);
    if (wait > 0) return refuse(c, httpError("rate_limited"), wait);
    const networks = [...deps.networks].filter((network) => (deps.scopedNetwork(c) ?? network) === network);
    try {
      const held = await Promise.all(
        networks.map(async (network) =>
          (await claims.store(network).list(record.id)).filter((row) => row.network === network),
        ),
      );
      c.header("Cache-Control", "no-store");
      return c.json({
        keyId: record.id,
        payees: held.flat().map((row) => ({
          network: row.network,
          address: row.address,
          signedAt: row.signedAt.toISOString(),
        })),
      });
    } catch (error) {
      return unavailable(c, error, "a key's claims could not be read");
    }
  });

  app.post(
    "/",
    bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => refuse(c, httpError("payload_too_large")) }),
    async (c) => {
      const body = claimRequest.safeParse(await c.req.json().catch(() => undefined));
      if (!body.success) {
        return refuse(
          c,
          httpError("bad_request", {
            reason:
              "Send JSON with network, address, signedAt (ISO 8601 in UTC, with milliseconds) and signature.",
          }),
        );
      }
      const { network, address, signedAt, signature } = body.data;
      const record = await caller(c, network);
      if (record instanceof Response) return record;
      if (!StrKey.isValidEd25519PublicKey(address))
        return refuse(c, payeeClaimError("payee_claim_account_unsupported"));
      const at = Date.parse(signedAt);
      const age = now() - at;
      if (Number.isNaN(at) || age > PAYEE_CLAIM_MAX_AGE_MS || age < -CLOCK_SKEW_MS)
        return refuse(c, payeeClaimError("payee_claim_stale"));
      const host = hostOf(c);
      const message =
        host === undefined
          ? undefined
          : payeeClaimMessage({
              host,
              network: network as StellarNetwork,
              address,
              keyId: record.id,
              signedAt,
            });
      if (message === undefined || !verifySignedMessage(address, message, signature))
        return refuse(c, payeeClaimError("payee_claim_signature_invalid"));
      try {
        // A signature proves the key, not the account: a key the account has retired, or one of several it
        // needs, must not decide who settles.
        const control = await claims.accountControl(network as StellarNetwork, address);
        if (
          control === undefined ||
          control.masterWeight === 0 ||
          control.masterWeight < control.mediumThreshold
        )
          return refuse(c, payeeClaimError("payee_claim_account_unsupported"));
        const outcome = await claims
          .store(network)
          .claim(
            { network, address, keyId: record.id, signedAt: new Date(at) },
            { maxPerKey: MAX_PAYEES_PER_KEY },
          );
        if (outcome.kind === "stale") return refuse(c, payeeClaimError("payee_claim_stale"));
        if (outcome.kind === "limit_reached") return refuse(c, payeeClaimError("payee_claim_limit_reached"));
        log.info(
          {
            keyId: record.id,
            network,
            address,
            ...(outcome.previousKeyId === undefined ? {} : { previousKeyId: outcome.previousKeyId }),
          },
          "payee claims: account claimed",
        );
        c.header("Cache-Control", "no-store");
        return c.json({
          keyId: record.id,
          network,
          address,
          signedAt,
          movedFromAnotherKey: outcome.previousKeyId !== undefined,
        });
      } catch (error) {
        return unavailable(c, error, "a claim could not be checked or stored");
      }
    },
  );

  app.delete("/", async (c) => {
    const network = c.req.query("network") ?? "";
    const address = c.req.query("address") ?? "";
    const record = await caller(c, network);
    if (record instanceof Response) return record;
    try {
      if (!(await claims.store(network).release(network, address, record.id)))
        return refuse(c, payeeClaimError("payee_claim_not_found"));
    } catch (error) {
      return unavailable(c, error, "a claim could not be released");
    }
    log.info({ keyId: record.id, network, address }, "payee claims: account released");
    return c.body(null, 204);
  });

  return app;
}
