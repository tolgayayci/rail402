import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { silentLogger, type StellarFacilitator } from "@rail402.dev/facilitator";
import type { PayeeClaimOutcome, PayeeClaimRow } from "@rail402.dev/store-postgres";
import { payeeClaimMessage, signMessage, type PayeeClaim } from "@rail402.dev/stellar";
import {
  AccessKeys,
  MAX_PAYEES_PER_KEY,
  Metrics,
  PAYEE_REQUESTS_PER_MINUTE,
  createApp,
  loadConfig,
  newAccessKey,
  type AccountControl,
  type PayeeClaimStore,
} from "@rail402.dev/service";
import { COLD_SIGNER, secretFile, sponsorKeyFile } from "./secret-fixtures.ts";

const TESTNET = "stellar:testnet" as const;
const PUBNET = "stellar:pubnet" as const;
const MAINNET_HOST = "mainnet.example.org";
const TESTNET_HOST = "testnet.example.org";
const USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";

const seller = newAccessKey("seller-1");
const other = newAccessKey("other-1");
const revoked = newAccessKey("revoked-1");
const testnetOnly = newAccessKey("testnet-1");
const keyFile = JSON.stringify({
  schemaVersion: 1,
  keys: [
    ["seller-1", seller.sha256, [TESTNET, PUBNET]],
    ["other-1", other.sha256, [TESTNET, PUBNET]],
    ["revoked-1", revoked.sha256, [TESTNET, PUBNET]],
    ["testnet-1", testnetOnly.sha256, [TESTNET]],
  ].map(([id, sha256, networks]) => ({
    id,
    sha256,
    networks,
    sponsorBudgetXlmPerHour: "2",
    expiresAt: "2099-01-01T00:00:00Z",
    createdAt: "2098-06-01T00:00:00Z",
    ...(id === "revoked-1" ? { revoked: true } : {}),
  })),
});

/** The database's rules in memory. */
class FakeClaims implements PayeeClaimStore {
  readonly rows = new Map<string, PayeeClaimRow>();
  failing = false;
  private check(): void {
    if (this.failing) throw new Error("database down");
  }
  async holder(network: string, address: string): Promise<string | undefined> {
    this.check();
    return Promise.resolve(this.rows.get(`${network}|${address}`)?.keyId);
  }
  async list(keyId: string): Promise<PayeeClaimRow[]> {
    this.check();
    return Promise.resolve([...this.rows.values()].filter((row) => row.keyId === keyId));
  }
  async claim(claim: PayeeClaimRow, limits: { maxPerKey: number }): Promise<PayeeClaimOutcome> {
    this.check();
    const id = `${claim.network}|${claim.address}`;
    const before = this.rows.get(id);
    if (before !== undefined && before.signedAt >= claim.signedAt) return Promise.resolve({ kind: "stale" });
    if ((await this.list(claim.keyId)).length >= limits.maxPerKey) return { kind: "limit_reached" };
    this.rows.set(id, claim);
    return before === undefined || before.keyId === claim.keyId
      ? { kind: "claimed" }
      : { kind: "claimed", previousKeyId: before.keyId };
  }
  async release(network: string, address: string, keyId: string): Promise<boolean> {
    this.check();
    const id = `${network}|${address}`;
    return Promise.resolve(this.rows.get(id)?.keyId === keyId && this.rows.delete(id));
  }
}

function make(options: { publicHosts?: boolean; claims?: boolean } = {}) {
  const config = loadConfig({
    NETWORKS: `${TESTNET},${PUBNET}`,
    STORE: "postgres",
    DATABASE_URL_FILE: secretFile("postgres://rail402@localhost/rail402", 0o440),
    MIGRATE_ON_START: "false",
    METRICS_PRIVATE_TOKEN_SHA256: "ab".repeat(32),
    TESTNET_RPC_URL: "https://soroban-testnet.stellar.org",
    TESTNET_SPONSOR_SECRET: Keypair.random().secret(),
    PUBNET_RPC_SINGLE_PROVIDER: "true",
    PUBNET_RPC_URL: "https://mainnet.sorobanrpc.com",
    PUBNET_SPONSOR_SECRET_FILE: sponsorKeyFile(Keypair.random().secret()),
    PUBNET_SPONSOR_COLD_SIGNER: COLD_SIGNER,
    PUBNET_REQUIRE_API_KEY: "true",
    API_KEYS_FILE: secretFile(keyFile),
    PUBNET_MAX_SPONSOR_SPEND_XLM_PER_HOUR: "10",
    PUBNET_MAX_TX_FEE_STROOPS: "300000",
    PUBNET_INCLUSION_FEE_STROOPS: "200",
    PUBNET_ASSETS: `${USDC}:USDC:7:10000`,
    ...(options.publicHosts === false
      ? {}
      : { PUBLIC_HOSTS: `${TESTNET_HOST}=${TESTNET},${MAINNET_HOST}=${PUBNET}` }),
  });
  const claims = new FakeClaims();
  const control = new Map<string, AccountControl | undefined>();
  const settled: string[] = [];
  const kinds = [TESTNET, PUBNET].flatMap((network) =>
    ["exact", "upto"].map((scheme) => ({ x402Version: 2, scheme, network })),
  );
  const facilitator = {
    core: {
      getSupported: () => ({ kinds, extensions: [], signers: {} }),
      verify: () => Promise.resolve({ isValid: true }),
      settle: (_payload: unknown, requirements: { amount: string; network: string }) => {
        settled.push(requirements.amount);
        return Promise.resolve({ success: true, transaction: "a".repeat(64), network: requirements.network });
      },
    },
    networks: new Map(),
  } as unknown as StellarFacilitator;
  const app = createApp({
    config,
    facilitator,
    metrics: new Metrics(),
    log: silentLogger,
    readiness: () => Promise.resolve({ ready: true, checks: {} }),
    version: "test",
    accessKeys: new AccessKeys(config.auth.keys, { rules: config.auth.rules }),
    ...(options.claims === false
      ? {}
      : {
          payeeClaims: {
            store: () => claims,
            accountControl: (_network, address) =>
              Promise.resolve(
                control.has(address) ? control.get(address) : { masterWeight: 1, mediumThreshold: 0 },
              ),
          },
        }),
  });
  const call = (
    method: string,
    path: string,
    init: { key?: string; body?: unknown; host?: string; ip?: string } = {},
  ) => {
    const host = init.host ?? MAINNET_HOST;
    return app.request(`https://${host}${path}`, {
      method,
      headers: {
        host,
        ...(init.key === undefined ? {} : { authorization: `Bearer ${init.key}` }),
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  };
  /** Claims `account` for a key, signed for what `signed` says and sent as `sent` says. */
  const claim = async (
    account: Keypair,
    key: { key: string; id: string },
    signed: Partial<PayeeClaim> = {},
    sent: { host?: string; signer?: Keypair; body?: Record<string, unknown> } = {},
  ) => {
    const facts: PayeeClaim = {
      host: MAINNET_HOST,
      network: PUBNET,
      address: account.publicKey(),
      keyId: key.id,
      signedAt: new Date().toISOString(),
      ...signed,
    };
    const response = await call("POST", "/keys/payees", {
      key: key.key,
      ...(sent.host === undefined ? {} : { host: sent.host }),
      body: {
        network: PUBNET,
        address: account.publicKey(),
        signedAt: facts.signedAt,
        signature: signMessage(sent.signer ?? account, payeeClaimMessage(facts)),
        ...sent.body,
      },
    });
    return { status: response.status, body: (await response.json()) as Body };
  };
  const settle = async (
    payTo: string,
    amount: string,
    key?: string,
    scheme = "upto",
    network: string = PUBNET,
    operation = "settle",
  ) => {
    const requirements = { scheme, network, amount, asset: USDC, payTo, maxTimeoutSeconds: 60, extra: {} };
    const response = await call("POST", `/${operation}`, {
      ...(key === undefined ? {} : { key }),
      host: network === PUBNET ? MAINNET_HOST : TESTNET_HOST,
      body: {
        x402Version: 2,
        paymentPayload: { x402Version: 2, accepted: requirements, payload: {} },
        paymentRequirements: requirements,
      },
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { call, claim, settle, claims, control, settled };
}

interface Body {
  readonly error?: { readonly code: string };
  readonly [field: string]: unknown;
}

const SELLER = { key: seller.key, id: "seller-1" };
const OTHER = { key: other.key, id: "other-1" };
const account = () => Keypair.random();

describe("claiming a payTo account", () => {
  it("stores the claim of the account's own signature, lists it and releases it", async () => {
    const { claim, call } = make();
    const payee = account();
    expect(await claim(payee, SELLER)).toMatchObject({
      status: 200,
      body: { keyId: "seller-1", network: PUBNET, address: payee.publicKey(), movedFromAnotherKey: false },
    });
    const list = async (key: string, host = MAINNET_HOST) =>
      (await (await call("GET", "/keys/payees", { key, host })).json()) as { payees: unknown[] };
    expect((await list(seller.key)).payees).toMatchObject([{ network: PUBNET, address: payee.publicKey() }]);
    expect((await list(seller.key, TESTNET_HOST)).payees).toEqual([]);
    expect((await list(other.key)).payees).toEqual([]);
    const target = `/keys/payees?network=${PUBNET}&address=${payee.publicKey()}`;
    const wrong = await call("DELETE", target, { key: other.key });
    expect(((await wrong.json()) as Body).error?.code).toBe("payee_claim_not_found");
    expect((await call("DELETE", target, { key: seller.key })).status).toBe(204);
    expect((await list(seller.key)).payees).toEqual([]);
  });

  it.each<[string, Partial<PayeeClaim>]>([
    ["host", { host: "evil.example" }],
    ["network", { network: TESTNET }],
    ["account", { address: Keypair.random().publicKey() }],
    ["access key", { keyId: "other-1" }],
  ])("refuses a signature given for another %s", async (_name, signed) => {
    const { claim, claims } = make();
    const refused = await claim(account(), SELLER, signed);
    expect(refused).toMatchObject({
      status: 403,
      body: { error: { code: "payee_claim_signature_invalid" } },
    });
    expect(claims.rows.size).toBe(0);
  });

  it("refuses a signature by a key that is not the account's", async () => {
    const { claim } = make();
    const refused = await claim(account(), SELLER, {}, { signer: account() });
    expect(refused.body.error?.code).toBe("payee_claim_signature_invalid");
  });

  it("does not take the host from a request that names an unknown one", async () => {
    const { claim } = make();
    // A signature another service obtained, relayed with that service's host name.
    const refused = await claim(account(), SELLER, { host: "evil.example" }, { host: "evil.example" });
    expect(refused.body.error?.code).toBe("payee_claim_signature_invalid");
  });

  it("takes the host of the request when the operator named none", async () => {
    const { claim } = make({ publicHosts: false });
    const own = { host: "localhost:8080" };
    expect((await claim(account(), SELLER, own, own)).status).toBe(200);
  });

  it("refuses a claim signed too long ago, in the future, or before the latest one", async () => {
    const { claim, claims } = make();
    const payee = account();
    const at = (offset: number) => ({ signedAt: new Date(Date.now() + offset).toISOString() });
    expect((await claim(payee, SELLER, at(-11 * 60_000))).body.error?.code).toBe("payee_claim_stale");
    expect((await claim(payee, SELLER, at(5 * 60_000))).body.error?.code).toBe("payee_claim_stale");
    expect((await claim(payee, SELLER, at(-60_000))).status).toBe(200);
    expect((await claim(payee, OTHER, at(-30_000))).body).toMatchObject({ movedFromAnotherKey: true });
    // The first key's older signature cannot take the account back.
    expect((await claim(payee, SELLER, at(-45_000))).body.error?.code).toBe("payee_claim_stale");
    expect(await claims.holder(PUBNET, payee.publicKey())).toBe("other-1");
  });

  it("refuses accounts whose own key does not decide alone", async () => {
    const { claim, control } = make();
    const cases: (AccountControl | undefined)[] = [
      undefined,
      { masterWeight: 0, mediumThreshold: 0 },
      { masterWeight: 1, mediumThreshold: 2 },
    ];
    for (const setup of cases) {
      const payee = account();
      control.set(payee.publicKey(), setup);
      expect(await claim(payee, SELLER)).toMatchObject({
        status: 422,
        body: { error: { code: "payee_claim_account_unsupported" } },
      });
    }
    const contract = await claim(account(), SELLER, {}, { body: { address: USDC } });
    expect(contract.body.error?.code).toBe("payee_claim_account_unsupported");
  });

  it("needs a usable key for the network, on the host that serves it", async () => {
    const { claim, call } = make();
    const code = async (response: Promise<{ body: Body }>) => (await response).body.error?.code;
    expect(await code(claim(account(), { key: revoked.key, id: "revoked-1" }))).toBe("unauthorized");
    expect(await code(claim(account(), { key: testnetOnly.key, id: "testnet-1" }))).toBe("forbidden");
    expect(await code(claim(account(), SELLER, {}, { host: TESTNET_HOST }))).toBe("bad_request");
    expect((await call("GET", "/keys/payees")).status).toBe(401);
    expect((await call("POST", "/keys/payees", { key: seller.key, body: { network: PUBNET } })).status).toBe(
      400,
    );
    const large = await call("POST", "/keys/payees", { key: seller.key, body: { a: "a".repeat(5_000) } });
    expect(large.status).toBe(413);
  });

  it("holds a key to its accounts and to its requests per minute", async () => {
    const { claim, claims } = make();
    for (let index = 0; index < MAX_PAYEES_PER_KEY; index++) {
      const address = Keypair.random().publicKey();
      claims.rows.set(`${PUBNET}|${address}`, {
        network: PUBNET,
        address,
        keyId: "seller-1",
        signedAt: new Date(0),
      });
    }
    expect((await claim(account(), SELLER)).body.error?.code).toBe("payee_claim_limit_reached");
    for (let index = 1; index < PAYEE_REQUESTS_PER_MINUTE; index++) await claim(account(), SELLER);
    expect((await claim(account(), SELLER)).body.error?.code).toBe("rate_limited");
    expect((await claim(account(), OTHER)).status).toBe(200);
  });

  it("answers 503 while the database does not", async () => {
    const { claim, claims, call } = make();
    claims.failing = true;
    expect((await claim(account(), SELLER)).status).toBe(503);
    expect((await call("GET", "/keys/payees", { key: seller.key })).status).toBe(503);
  });

  it("is not served without a store for claims", async () => {
    const { claim, settle } = make({ claims: false });
    expect((await claim(account(), SELLER)).status).toBe(404);
    expect((await settle(account().publicKey(), "0", other.key)).body).toMatchObject({ success: true });
  });
});

describe("settling upto payments to a claimed account", () => {
  it("settles for the claim's key only, and asks before the payment is touched", async () => {
    const { claim, settle, settled } = make();
    const payee = account();
    await claim(payee, SELLER);
    // The buyer, with a key of its own, names zero before the seller does.
    const buyer = await settle(payee.publicKey(), "0", other.key);
    expect(buyer).toMatchObject({
      status: 200,
      body: { success: false, errorReason: "settle_upto_stellar_payee_claimed", transaction: "" },
    });
    expect(settled).toEqual([]);
    expect((await settle(payee.publicKey(), "5000", seller.key)).body).toMatchObject({ success: true });
    expect(settled).toEqual(["5000"]);
  });

  it("refuses a caller without a key where keys are optional", async () => {
    const { settle, claims, settled } = make();
    const address = account().publicKey();
    claims.rows.set(`${TESTNET}|${address}`, {
      network: TESTNET,
      address,
      keyId: "seller-1",
      signedAt: new Date(),
    });
    const anonymous = await settle(address, "0", undefined, "upto", TESTNET);
    expect(anonymous.body["errorReason"]).toBe("settle_upto_stellar_payee_claimed");
    expect((await settle(address, "7", seller.key, "upto", TESTNET)).body).toMatchObject({ success: true });
    expect(settled).toEqual(["7"]);
  });

  it("leaves unclaimed accounts, other networks, exact payments and /verify as they were", async () => {
    const { claim, settle } = make();
    const payee = account();
    await claim(payee, SELLER);
    const address = payee.publicKey();
    expect((await settle(account().publicKey(), "1", other.key)).body).toMatchObject({ success: true });
    expect((await settle(address, "1", undefined, "upto", TESTNET)).body).toMatchObject({ success: true });
    expect((await settle(address, "1", other.key, "exact")).body).toMatchObject({ success: true });
    const verified = await settle(address, "1", other.key, "upto", PUBNET, "verify");
    expect(verified.body).toMatchObject({ isValid: true });
  });

  it("refuses upto settlements while claims cannot be read, and settles exact ones", async () => {
    const { settle, claims, settled } = make();
    claims.failing = true;
    const address = account().publicKey();
    expect(await settle(address, "1", seller.key)).toMatchObject({
      status: 503,
      body: { success: false, errorReason: "service_unavailable" },
    });
    expect(settled).toEqual([]);
    expect((await settle(address, "2", seller.key, "exact")).body).toMatchObject({ success: true });
  });
});
