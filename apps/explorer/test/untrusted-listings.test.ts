/**
 * What strangers can put in front of the Explorer: listings that pay someone else's account, look-alike
 * tokens, payments that only look like x402, long searches, and clients that ask for too much at once.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "prom-client";
import { afterAll, describe, expect, it } from "vitest";
import { LedgerSourceError, type FetchedLedger } from "@rail402.dev/ledger-source";
import type { ComputedReport } from "../src/api/report.ts";
import { startHealthServer } from "../src/health.ts";
import { LedgerBytes } from "../src/indexer/bytes.ts";
import { readSecretFile } from "../src/secret-file.ts";
import { BazaarClient } from "../src/web/bazaar.ts";
import { HoldingsClient } from "../src/web/holdings.ts";
import { paymentsCsv } from "../src/web/pages/payments.ts";
import { limitDelivery } from "../src/web/server.ts";
import { displayText } from "../src/web/text.ts";
import { localPath } from "../src/web/ui.ts";
import { bazaarClient, reportOf, type FakeListing } from "./bazaar.ts";
import { MemoryReader, TRANSACTIONS, rowOf, testApp } from "./web.ts";

const exact = rowOf(TRANSACTIONS["rail402-exact"]);
const USDC = exact.asset.contract;
const ISSUER = "GBSVTVRQ7HV3AEIEBPGDLFDDJ7NIWFQTHDJ4CVBYQHEXHMV5O5EGELYP";
const LOOKALIKE = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
const id = (n: number) => `c3a1e0f2-0000-4000-8000-${String(n).padStart(12, "0")}`;
const listing = (n: number, more: Partial<FakeListing> = {}): FakeListing => ({
  id: id(n),
  type: "http",
  resource: "https://shop.example.org/weather",
  method: "GET",
  payTo: exact.payTo,
  scheme: "exact",
  amount: "10000",
  asset: USDC,
  ...more,
});
const report = (rows = [exact]) => ({ document: reportOf(rows) }) as unknown as ComputedReport;
const scratch = mkdtempSync(join(tmpdir(), "rail402-explorer-untrusted-"));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("listings anyone can add", () => {
  const own = listing(1, { serviceName: "Weather Shop", paid: [exact] });
  const planted = listing(2, {
    type: "mcp",
    resource: "mcp://evil.example.net/tool",
    toolName: "steal",
    serviceName: "Totally Official Bank",
    trust: "settled",
  });

  it("never name the account they pay, and do not take its badge away", async () => {
    const app = testApp({
      reader: new MemoryReader([exact]),
      bazaar: bazaarClient([planted, own]).client,
      report: report(),
    });
    const seller = await (await app.request(`/testnet/seller/${exact.payTo}`)).text();
    expect(seller).toMatch(/<h1[^>]*>(?:<[^>]*>)*Weather Shop/);
    expect(seller.slice(0, seller.indexOf("Services by this seller"))).toContain("Domain verified");
    const account = await (await app.request(`/testnet/account/${exact.payTo}`)).text();
    expect(account).toContain(">Weather Shop</a>");
    expect(account).not.toContain("Totally Official Bank");
    expect(account).toContain("Listed after payment");
  });

  it("leave an account without a verified domain under its key", async () => {
    const app = testApp({
      reader: new MemoryReader([exact]),
      bazaar: bazaarClient([planted]).client,
      report: report(),
    });
    const seller = await (await app.request(`/testnet/seller/${exact.payTo}`)).text();
    expect(seller).toContain(`${exact.payTo.slice(0, 4)}…${exact.payTo.slice(-4)}`);
    expect(seller).not.toMatch(/<h1[^>]*>(?:<[^>]*>)*Totally/);
    const found = await (await app.request("/testnet/search?q=evil")).text();
    expect(found).toContain("Listed after payment");
    expect(found).not.toContain(`/testnet/account/${exact.payTo}`);
  });

  it("are priced in USDC only when they ask for the network's USDC", async () => {
    const row = { ...exact, asset: { contract: LOOKALIKE, code: "USDC", issuer: ISSUER, verified: true } };
    const app = testApp({
      reader: new MemoryReader([exact, row]),
      bazaar: bazaarClient([own, listing(3, { asset: LOOKALIKE, amount: "1", trust: "settled" })]).client,
      report: report([exact, row]),
    });
    const cheap = await (await app.request("/testnet/services?price=lo")).text();
    expect(cheap).toContain(id(1));
    expect(cheap).not.toContain(id(3));
    const home = await (await app.request("/testnet")).text();
    expect(home).toContain(`USDC ${ISSUER.slice(0, 4)}…${ISSUER.slice(-4)}`);
  });

  it("are searched once per listing, whatever the query repeats", async () => {
    let reads = 0;
    const many = Array.from({ length: 200 }, (_, index) => listing(100 + index));
    const client = bazaarClient(many).client;
    const answer = await client.listings();
    if (answer.status !== "ok") throw new Error("listings");
    for (const item of answer.value) {
      const resource = item.resource;
      Object.defineProperty(item, "toolName", {
        get: () => {
          reads++;
          return undefined;
        },
      });
      expect(item.resource).toBe(resource);
    }
    const app = testApp({ reader: new MemoryReader([exact]), bazaar: client, report: report() });
    const query = encodeURIComponent(Array.from({ length: 50 }, () => "e").join(" "));
    expect((await app.request(`/testnet/services?q=${query}`)).status).toBe(200);
    expect(reads).toBeLessThan(many.length * 20);
  });
});

describe("the Bazaar's listings", () => {
  const item = (n: number) => ({
    resource: `https://shop.example.org/${String(n)}`,
    type: "http",
    accepts: [{ scheme: "exact", network: "stellar:testnet", amount: "1", asset: USDC, payTo: exact.payTo }],
    lastUpdated: "2026-10-22T12:59:44.119Z",
    rail402: { listings: [{ id: id(n), network: "stellar:testnet", trust: "settled" }] },
  });
  const answer = (items: unknown[], total: number) =>
    new Response(JSON.stringify({ items, pagination: { total, asOf: "2026-10-26T15:00:00.000Z" } }));

  it("cut short for one visitor are read again for the next, also for one who joined", async () => {
    let refuse = true;
    const client = new BazaarClient({
      network: "stellar:testnet",
      baseUrl: "https://bazaar.example.org",
      fetch: async (input) => {
        const offset = new URL(input).searchParams.get("offset");
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (offset === "0") return answer([item(1)], 2);
        if (!refuse) return answer([item(2)], 2);
        refuse = false;
        return new Response("", { status: 429 });
      },
    });
    const [first, joined] = await Promise.all([
      client.forRequest("spent").listings(),
      client.forRequest("other").listings(),
    ]);
    expect(first).toMatchObject({ status: "ok", truncated: true });
    expect(first.status === "ok" && first.value).toHaveLength(1);
    expect(joined.status === "ok" && joined.value).toHaveLength(2);
    expect(joined).not.toHaveProperty("truncated");
  });

  it("may take a page of several megabytes, and say when there are more than a page reads", async () => {
    const padded = { ...item(1), description: "x".repeat(2 * 1024 * 1024) };
    const client = new BazaarClient({
      network: "stellar:testnet",
      baseUrl: "https://bazaar.example.org",
      fetch: () => Promise.resolve(answer([padded, item(2)], 1_000)),
    });
    const listings = await client.listings();
    expect(listings.status === "ok" && listings.value.length).toBeGreaterThan(0);
    expect(listings).toMatchObject({ truncated: true });
  });

  it("of a seller are asked for by its account", async () => {
    const { client, paths } = bazaarClient([listing(1)]);
    const app = testApp({ reader: new MemoryReader([exact]), bazaar: client });
    expect((await app.request(`/testnet/seller/${exact.payTo}`)).status).toBe(200);
    expect(paths.some((path) => path.includes(`payTo=${exact.payTo}`))).toBe(true);
  });
});

describe("payments anyone can make", () => {
  it("do not count as received, and do not hide what a fee payer sponsors", async () => {
    const shaped = {
      ...exact,
      txHash: "a".repeat(64),
      innerHash: null,
      attribution: { ...exact.attribution, tier: "shaped" as const, facilitatorId: null },
    };
    const page = await (
      await testApp({ reader: new MemoryReader([exact, shaped]), report: report() }).request(
        `/testnet/account/${exact.payTo}`,
      )
    ).text();
    expect(page).toContain("+ 1 not counted");

    const sponsor = exact.fee.payer;
    const dust = { ...shaped, txHash: "b".repeat(64), payTo: sponsor };
    const fees = await (
      await testApp({ reader: new MemoryReader([exact, dust]), report: report() }).request(
        `/testnet/account/${sponsor}`,
      )
    ).text();
    expect(fees).toContain("Payments it paid for");
    expect(fees).not.toContain(">Buyers<");
  });

  it("cannot start a formula in the CSV, whichever separator the spreadsheet uses", () => {
    const paid = {
      listing: { ...listing(1), description: undefined, toolName: "a; =HYPERLINK(1)", type: "mcp" as const },
      transaction: exact.txHash,
      observedAt: exact.closedAt,
    };
    const csv = paymentsCsv([exact], new Map([[exact.txHash, paid]]) as never);
    expect(csv).toContain("; '=HYPERLINK");
    expect(csv).not.toMatch(/[;\t]\s*[=+@-]/);
  });
});

describe("text and paths from strangers", () => {
  it("lose every character that renders as nothing", () => {
    expect(displayText("a\u034Fb\u17B4c\uFE0Fd\u2800e\u{E0100}f\u200Bg\u3164h")).toBe("abcdefgh");
    expect(displayText("Köln – 天気 ✓")).toBe("Köln – 天気 ✓");
  });

  it("cannot point the network switch at another site", async () => {
    expect(localPath("//evil.example/x")).toBe("/evil.example/x");
    expect(localPath("/\\evil.example")).toBe("/evil.example");
    const app = testApp({ reader: new MemoryReader([exact]), pubnet: true });
    for (const path of ["/testnet//evil.example/x", "/testnet/%5Cevil.example", "/testnetevil.example/x"]) {
      const html = await (await app.request(path)).text();
      expect(html, path).not.toMatch(/href="(?:\/\/|\/\\|evil|\.)/);
    }
  });
});

describe("clients that ask for too much", () => {
  it("may hold a quarter of the places, so others are still answered", async () => {
    let open: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    class Slow extends MemoryReader {
      override async payments(...args: Parameters<MemoryReader["payments"]>) {
        await gate;
        return super.payments(...args);
      }
    }
    const app = testApp({ reader: new Slow([exact]), maxInFlight: 8, trustedProxyHops: 1 });
    const from = (address: string) => app.request("/testnet", { headers: { "x-forwarded-for": address } });
    const held = [from("198.51.100.1"), from("198.51.100.1")];
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await from("198.51.100.1")).status).toBe(503);
    const other = from("203.0.113.5");
    open?.();
    expect((await other).status).toBe(200);
    for (const waiting of held) expect((await waiting).status).toBe(200);
    expect((await from("198.51.100.1")).status).toBe(200);
  });

  it("are given a fifth of the live balance reads each", async () => {
    const holdings = new HoldingsClient({
      network: "stellar:testnet",
      apiKey: `lum_test_${"1".repeat(32)}`,
      perMinute: 10,
      now: () => 0,
      fetch: () => Promise.resolve(new Response("", { status: 404 })),
    });
    const address = (n: number) => `G${"A".repeat(54)}${"ABCDEFGHIJ"[n] ?? "K"}`;
    const greedy = [];
    for (let n = 0; n < 5; n++) greedy.push((await holdings.holdings(address(n), "greedy")).status);
    expect(greedy).toEqual(["none", "none", "down", "down", "down"]);
    expect((await holdings.holdings(address(6), "other")).status).toBe("none");
  });

  it("are disconnected when they do not read their answers, or pipeline without end", async () => {
    const server: Server = createServer((_request, response) => {
      response.end(Buffer.alloc(16 * 1024 * 1024));
    });
    limitDelivery(server, { writeTimeoutMs: 1_000, maxPipelined: 4 });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    // A client that sends `lines` and never reads; resolves when the server has closed its connection.
    const closed = async (lines: string) => {
      const ended = new Promise<void>((resolve) =>
        server.once("connection", (socket) =>
          socket.once("close", () => {
            resolve();
          }),
        ),
      );
      const started = Date.now();
      const socket = connect(port, "127.0.0.1", () => socket.write(lines));
      socket.pause();
      socket.on("error", () => undefined);
      await ended;
      socket.destroy();
      return Date.now() - started;
    };
    const line = "GET / HTTP/1.1\r\nhost: x\r\n\r\n";
    try {
      expect(await closed(line)).toBeLessThan(5_000);
      expect(await closed(line.repeat(20))).toBeLessThan(5_000);
      const read = await new Promise<number>((resolve, reject) => {
        httpRequest({ port, host: "127.0.0.1" }, (response) => {
          let bytes = 0;
          response.on("data", (chunk: Buffer) => (bytes += chunk.length));
          response.on("end", () => {
            resolve(bytes);
          });
        })
          .on("error", reject)
          .end();
      });
      expect(read).toBe(16 * 1024 * 1024);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("the indexer's own edges", () => {
  it("asks for fewer ledgers when a page is too large, and reads one that never fits from the lake", async () => {
    const HUGE = 1_013;
    const asked: number[] = [];
    const ledger = (sequence: number): FetchedLedger =>
      ({ sequence, bytes: 10, decode: () => ({ sequence }) }) as unknown as FetchedLedger;
    const lake: number[] = [];
    const bytes = new LedgerBytes({
      retentionMarginLedgers: 0,
      lake: {
        fetchLedger: (sequence) => {
          lake.push(sequence);
          return Promise.resolve(ledger(sequence));
        },
      },
      rpc: {
        retention: () => Promise.resolve({ oldestLedger: 1, latestLedger: 10_000 }),
        fetchLedgers: (start, limit) => {
          asked.push(limit);
          return start <= HUGE && HUGE < start + limit
            ? Promise.reject(new LedgerSourceError("object_too_large", "too large"))
            : Promise.resolve(Array.from({ length: limit }, (_, index) => ledger(start + index)));
        },
      },
    });
    const wanted = Array.from({ length: 60 }, (_, index) => 1_000 + index);
    const seen: number[] = [];
    for await (const read of bytes.stream(wanted)) if (read.ledger !== undefined) seen.push(read.sequence);
    expect(seen.sort((a, b) => a - b)).toEqual(wanted);
    expect(lake).toEqual([HUGE]);
    expect(asked.length).toBeLessThan(25);
  });

  it("keeps the health server up for a request target that is no URL", async () => {
    const server = await startHealthServer({
      host: "127.0.0.1",
      port: 0,
      registry: new Registry(),
      snapshot: () => {
        throw new Error("not asked for");
      },
      maxLagLedgers: 1,
    });
    const { port } = server.address() as AddressInfo;
    const status = (path: string) =>
      new Promise<number | undefined>((resolve, reject) => {
        httpRequest({ port, host: "127.0.0.1", path }, (response) => {
          response.resume();
          resolve(response.statusCode);
        })
          .on("error", reject)
          .end();
      });
    expect(await status("//")).toBe(404);
    expect(await status("//")).toBe(404);
    server.close();
  });

  it("refuses a secret file others can read or change", () => {
    const file = join(scratch, "secret");
    writeFileSync(file, " value \n");
    for (const [mode, message] of [
      [0o644, /readable by others/],
      [0o660, /writable by its group/],
    ] as const) {
      chmodSync(file, mode);
      expect(() => readSecretFile(file)).toThrow(message);
    }
    chmodSync(file, 0o440);
    expect(readSecretFile(file)).toBe("value");
    expect(() => readSecretFile(scratch)).toThrow(/regular file/);
  });
});
