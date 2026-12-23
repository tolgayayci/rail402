import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { x402ResourceServer, type FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements, SettleResponse } from "@x402/core/types";
import { paymentMiddleware } from "@x402/express";
import { ExactStellarScheme as ExactStellarServer } from "@x402/stellar/exact/server";
import { createEd25519Signer } from "@x402/stellar";
import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET, USDC } from "@rail402.dev/stellar";
import { encodeAuthorizationEntry, unsignedPayerEntry } from "@rail402.dev/upto";
import { randomContractId } from "@rail402.dev/testkit";
import {
  MemoryPaymentLocks,
  UptoStellarServerScheme,
  setUptoCharge,
  withPaymentLock,
  type PaymentLocks,
} from "@rail402.dev/sdk/seller";
import { tamperingClient } from "./helpers.ts";

type Scheme = "exact" | "upto";

const AUTHORITY = Keypair.random().publicKey();
const PAY_TO = Keypair.random().publicKey();
const servers: Server[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
});

/** A facilitator that approves every payment until it settles, unless the test queues a failure. */
function facilitatorStub() {
  const settled = new Set<string>();
  const state = {
    settles: 0,
    refuseVerify: 0,
    failSettle: 0,
    failReason: "channel_busy",
    verifyDelays: [] as number[],
  };
  const idOf = (payload: PaymentPayload) => JSON.stringify(payload.payload);
  const client: FacilitatorClient = {
    getSupported: () =>
      Promise.resolve({
        kinds: (["exact", "upto"] as const).map((scheme) => ({
          x402Version: 2,
          scheme,
          network: TESTNET,
          extra: { areFeesSponsored: true, ...(scheme === "upto" ? { facilitatorAddress: AUTHORITY } : {}) },
        })),
        extensions: [],
        signers: {},
      }),
    verify: async (payload) => {
      const isValid = state.refuseVerify === 0 && !settled.has(idOf(payload));
      if (state.refuseVerify > 0) state.refuseVerify--;
      await new Promise((resolve) => setTimeout(resolve, state.verifyDelays.shift() ?? 0));
      return isValid ? { isValid } : { isValid, invalidReason: "refused_by_stub" };
    },
    settle: (payload): Promise<SettleResponse> => {
      state.settles++;
      if (state.failSettle > 0) {
        state.failSettle--;
        return Promise.resolve({
          success: false,
          errorReason: state.failReason,
          transaction: "",
          network: TESTNET,
        });
      }
      settled.add(idOf(payload));
      return Promise.resolve({ success: true, transaction: "ab".repeat(32), network: TESTNET, payer: "" });
    },
  };
  return { client, state };
}

/** A stock express seller in the default flow; its handler counts its runs and can fail. */
async function startSeller(
  scheme: Scheme,
  client: FacilitatorClient,
  options: { readonly locks?: PaymentLocks; readonly unlocked?: boolean } = {},
) {
  const stock = new x402ResourceServer(client)
    .register(TESTNET, new ExactStellarServer())
    .register(TESTNET, new UptoStellarServerScheme());
  const refused: string[] = [];
  const resourceServer =
    options.unlocked === true
      ? stock
      : withPaymentLock(stock, {
          ...(options.locks === undefined ? {} : { locks: options.locks }),
          onRefused: ({ payer }) => refused.push(payer),
        });
  const work = { runs: 0, fail: 0 };
  const app = express();
  app.use(
    paymentMiddleware(
      {
        "GET /answer": {
          accepts: {
            scheme,
            network: TESTNET,
            payTo: PAY_TO,
            price: { asset: USDC[TESTNET].contract, amount: "100000" },
            maxTimeoutSeconds: 60,
          },
          description: "An answer that costs the seller tokens",
        },
      },
      resourceServer,
    ),
  );
  app.get("/answer", async (_request, response) => {
    work.runs++;
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (work.fail > 0) {
      work.fail--;
      response.status(500).json({ error: "model failed" });
      return;
    }
    if (scheme === "upto") setUptoCharge(response, 40_000n);
    response.json({ answer: 42 });
  });
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise((resolve) => server.once("listening", resolve));
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/answer`, work, refused };
}

async function requirementsOf(url: string) {
  const unpaid = await fetch(url);
  expect(unpaid.status).toBe(402);
  const required = decodePaymentRequiredHeader(unpaid.headers.get("payment-required") ?? "");
  return { required, accepted: required.accepts[0] as PaymentRequirements };
}

/** One payment by `payer` for what the seller asks, with nonce 99. */
async function pay(url: string, scheme: Scheme, payer = Keypair.random()) {
  const { required, accepted } = await requirementsOf(url);
  const payload =
    scheme === "exact"
      ? (
          await tamperingClient(createEd25519Signer(payer.secret(), TESTNET)).createPaymentPayload(
            2,
            accepted,
          )
        ).payload
      : {
          authorization: encodeAuthorizationEntry(
            unsignedPayerEntry({
              contract: randomContractId(),
              payer: payer.publicKey(),
              terms: {
                expirationLedger: 1_000,
                facilitator: AUTHORITY,
                maxAmount: BigInt(accepted.amount),
                recipient: accepted.payTo,
                token: accepted.asset,
                validAfterLedger: 0,
              },
              nonce: 99n,
              credential: "address_v2",
            }),
          ),
        };
  return encodePaymentSignatureHeader({ x402Version: 2, resource: required.resource, accepted, payload });
}

async function send(url: string, payment: string) {
  const response = await fetch(url, { headers: { "payment-signature": payment } });
  await response.arrayBuffer();
  const required = response.headers.get("payment-required");
  return {
    status: response.status,
    error: required === null ? undefined : decodePaymentRequiredHeader(required).error,
  };
}

const copies = (url: string, payment: string) =>
  Promise.all(Array.from({ length: 5 }, () => send(url, payment)));

describe.each(["exact", "upto"] as const)("withPaymentLock on a stock seller, %s", (scheme) => {
  it("runs the handler once for copies of one payment sent together", async () => {
    const { client, state } = facilitatorStub();
    const seller = await startSeller(scheme, client);
    const payer = Keypair.random();
    const answers = await copies(seller.url, await pay(seller.url, scheme, payer));
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 402, 402, 402, 402]);
    expect(answers.filter(({ error }) => error === "seller_payment_in_progress")).toHaveLength(4);
    expect(seller.work.runs).toBe(1);
    expect(state.settles).toBe(1);
    expect(seller.refused).toEqual(Array.from({ length: 4 }, () => payer.publicKey()));
  });

  it("without the lock runs the handler for every copy", async () => {
    const { client } = facilitatorStub();
    const seller = await startSeller(scheme, client, { unlocked: true });
    await copies(seller.url, await pay(seller.url, scheme));
    expect(seller.work.runs).toBe(5);
  });

  it("serves the same payment again after the handler or the settlement failed", async () => {
    const { client, state } = facilitatorStub();
    const seller = await startSeller(scheme, client);
    const payment = await pay(seller.url, scheme);
    seller.work.fail = 1;
    expect((await send(seller.url, payment)).status).toBe(500);
    state.failSettle = 1;
    expect((await send(seller.url, payment)).status).toBe(402);
    expect((await send(seller.url, payment)).status).toBe(200);
    expect(seller.work.runs).toBe(3);
  });

  it("refuses a copy whose verification ends after the payment settled", async () => {
    const { client, state } = facilitatorStub();
    const seller = await startSeller(scheme, client);
    const payment = await pay(seller.url, scheme);
    state.verifyDelays = [0, 400];
    const [first, late] = await Promise.all([send(seller.url, payment), send(seller.url, payment)]);
    expect([first.status, late.status].sort()).toEqual([200, 402]);
    expect([first.error, late.error]).toContain("seller_payment_in_progress");
    expect(seller.work.runs).toBe(1);
  });

  it.each(["duplicate_settlement", "seller_settlement_repeat"])(
    "keeps the lock when the settlement answers %s",
    async (reason) => {
      const { client, state } = facilitatorStub();
      const seller = await startSeller(scheme, client);
      const payment = await pay(seller.url, scheme);
      state.failSettle = 1;
      state.failReason = reason;
      expect((await send(seller.url, payment)).status).toBe(402);
      expect((await send(seller.url, payment)).error).toBe("seller_payment_in_progress");
      expect(seller.work.runs).toBe(1);
    },
  );

  it("locks a verified payment it cannot read by its payload", async () => {
    const { client } = facilitatorStub();
    const seller = await startSeller(scheme, client);
    const { required, accepted } = await requirementsOf(seller.url);
    const signed = (marker: string) =>
      encodePaymentSignatureHeader({
        x402Version: 2,
        resource: required.resource,
        accepted,
        payload: { future: marker },
      });
    const answers = await copies(seller.url, signed("a"));
    expect(answers.filter(({ status }) => status === 200)).toHaveLength(1);
    expect(seller.work.runs).toBe(1);
    expect((await send(seller.url, signed("b"))).status).toBe(200);
  });

  it("takes no lock for a payment the facilitator refuses", async () => {
    const { client, state } = facilitatorStub();
    const seller = await startSeller(scheme, client);
    const payment = await pay(seller.url, scheme);
    state.refuseVerify = 1;
    expect(await send(seller.url, payment)).toEqual({ status: 402, error: "refused_by_stub" });
    expect((await send(seller.url, payment)).status).toBe(200);
  });

  it("serves different payments side by side", async () => {
    const { client } = facilitatorStub();
    const seller = await startSeller(scheme, client);
    const payments = await Promise.all([pay(seller.url, scheme), pay(seller.url, scheme)]);
    const answers = await Promise.all(payments.map((payment) => send(seller.url, payment)));
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
  });

  it("refuses the request when the locks cannot be reached", async () => {
    const { client } = facilitatorStub();
    const seller = await startSeller(scheme, client, {
      locks: { acquire: () => Promise.reject(new Error("database down")), release: () => undefined },
    });
    expect((await send(seller.url, await pay(seller.url, scheme))).status).toBe(402);
    expect(seller.work.runs).toBe(0);
  });

  it("covers several replicas through shared locks", async () => {
    const { client } = facilitatorStub();
    const locks = new MemoryPaymentLocks();
    const [a, b] = [
      await startSeller(scheme, client, { locks }),
      await startSeller(scheme, client, { locks }),
    ];
    const payment = await pay(a.url, scheme);
    const answers = await Promise.all([send(a.url, payment), send(b.url, payment)]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 402]);
    expect(a.work.runs + b.work.runs).toBe(1);
  });
});

describe("MemoryPaymentLocks", () => {
  it("frees a lock for its owner only, and when it expires", () => {
    vi.useFakeTimers();
    const locks = new MemoryPaymentLocks();
    expect(locks.acquire("k", "a", 1_000)).toBe(true);
    expect(locks.acquire("k", "b", 1_000)).toBe(false);
    locks.release("k", "b");
    expect(locks.acquire("k", "b", 1_000)).toBe(false);
    vi.advanceTimersByTime(1_001);
    expect(locks.acquire("k", "b", 60_000)).toBe(true);
    locks.release("k", "a");
    expect(locks.acquire("k", "c", 1_000)).toBe(false);
    locks.release("k", "b");
    expect(locks.acquire("k", "c", 1_000)).toBe(true);
  });
});
