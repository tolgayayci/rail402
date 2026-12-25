import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { payeeClaimMessage, verifySignedMessage } from "@rail402.dev/stellar";
import { EXIT } from "@rail402.dev/cli";
import { cli, sandboxHome } from "./helpers.ts";

let home: ReturnType<typeof sandboxHome>;
beforeEach(() => {
  home = sandboxHome();
});
afterEach(() => {
  home.dispose();
});

const API_KEY = `r402_gh-42_${"k".repeat(43)}`;
const FACILITATOR = "https://facilitator.example";

interface Sent {
  readonly url: string;
  readonly init: RequestInit;
}

function claim(
  options: {
    payee?: Keypair;
    address?: string;
    apiKey?: string;
    args?: string[];
    facilitator?: null;
    network?: string;
    answer?: () => Response;
  } = {},
) {
  const payee = options.payee ?? Keypair.random();
  const keyFile = join(home.dir, "payee.key");
  writeFileSync(
    keyFile,
    `# rail402-key network=${options.network ?? "stellar:testnet"}\n${payee.secret()}\n`,
    { mode: 0o600 },
  );
  const sent: Sent[] = [];
  const apiKey = "apiKey" in options ? options.apiKey : API_KEY;
  const result = cli(
    [
      "seller",
      "claim",
      options.address ?? payee.publicKey(),
      "--key-file",
      keyFile,
      ...(options.facilitator === null ? [] : ["--facilitator-url", FACILITATOR]),
      "--json",
      ...(options.args ?? []),
    ],
    { ...home.env, ...(apiKey === undefined ? {} : { RAIL402_API_KEY: apiKey }) },
    {
      fetch: (url, init) => {
        sent.push({ url: url instanceof Request ? url.url : url.toString(), init: init ?? {} });
        return Promise.resolve(options.answer?.() ?? Response.json({ movedFromAnotherKey: true }));
      },
    },
  );
  return { payee, sent, result };
}

describe("rail402 seller claim", () => {
  it("signs the claim with the account's key and sends the signature, never the key", async () => {
    const { payee, sent, result } = claim();
    const run = await result;
    expect(run.status).toBe(EXIT.ok);
    expect(run.json()).toMatchObject({
      ok: true,
      command: "seller claim",
      result: { host: "facilitator.example", keyId: "gh-42", movedFromAnotherKey: true },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`${FACILITATOR}/keys/payees`);
    expect(sent[0]?.init).toMatchObject({ method: "POST", redirect: "error" });
    const body = JSON.parse(sent[0]?.init.body as string) as Record<string, string>;
    const message = payeeClaimMessage({
      host: "facilitator.example",
      network: "stellar:testnet",
      address: payee.publicKey(),
      keyId: "gh-42",
      signedAt: body["signedAt"] ?? "",
    });
    expect(verifySignedMessage(payee.publicKey(), message, body["signature"] ?? "")).toBe(true);
    const everything = JSON.stringify([body, run.stdout, run.stderr]);
    expect(everything).not.toContain(payee.secret());
    expect(run.stdout + run.stderr).not.toContain("k".repeat(43));
  });

  it("claims on pubnet with a key file tagged for pubnet", async () => {
    const { payee, sent, result } = claim({
      network: "stellar:pubnet",
      args: ["--network", "stellar:pubnet"],
    });
    expect((await result).status).toBe(EXIT.ok);
    expect(JSON.parse(sent[0]?.init.body as string)).toMatchObject({
      network: "stellar:pubnet",
      address: payee.publicKey(),
    });
  });

  it("sends nothing without the access key, for another account, or with a flag it does not take", async () => {
    const cases = [
      claim({ apiKey: undefined }),
      claim({ apiKey: "not-a-key" }),
      claim({ address: Keypair.random().publicKey() }),
      claim({ args: ["--tool", "x"] }),
      // The access key never goes to a default facilitator.
      claim({ facilitator: null }),
      // A key file tagged for the other network.
      claim({ args: ["--network", "stellar:pubnet"] }),
    ];
    for (const { result, sent } of cases) {
      expect((await result).status).toBe(EXIT.usage);
      expect(sent).toEqual([]);
    }
  });

  it("reports the facilitator's refusal, and an outage as worth retrying", async () => {
    const refused = await claim({
      answer: () =>
        Response.json(
          { error: { code: "payee_claim_stale", reason: "Sign a new one.", retryable: false } },
          { status: 409 },
        ),
    }).result;
    expect(refused.status).toBe(EXIT.usage);
    expect(refused.json()).toMatchObject({
      error: {
        code: "seller_payee_claim_refused",
        reason: "Sign a new one.",
        details: { facilitatorCode: "payee_claim_stale" },
      },
    });
    const missing = await claim({ answer: () => new Response("", { status: 404 }) }).result;
    expect(missing.json()).toMatchObject({ error: { code: "seller_payee_claim_refused" } });
    const down = await claim({ answer: () => new Response("", { status: 503 }) }).result;
    expect(down.status).toBe(EXIT.unavailable);
    expect(down.json()).toMatchObject({ error: { code: "seller_facilitator_unreachable", retryable: true } });
  });
});
