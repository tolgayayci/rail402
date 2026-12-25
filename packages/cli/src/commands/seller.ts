import { readFileSync, statSync } from "node:fs";
import {
  HTTP_METHODS,
  KeyHolder,
  TESTNET,
  loadSigner,
  paymentError,
  type HttpMethod,
} from "@rail402.dev/sdk";
import type { OriginReport, ValidationReport } from "@rail402.dev/sdk/seller";
import { booleanFlag, stringFlag } from "../args.ts";
import { EXIT, usage } from "../codes.ts";
import type { CommandHandler, CommandInput, CommandOutcome } from "../command.ts";
import { clean, fields } from "../output.ts";

/**
 * `rail402 seller check <url>` checks a live paid resource the way the Rail402 catalog will: the
 * unpaid request, the catalog's own validation of its discovery metadata, whether payTo can receive
 * the asset, whether the facilitator settles it, and the domain's stellar.toml claim.
 * `rail402 seller validate <file>` runs the catalog's validation on a saved PAYMENT-REQUIRED (JSON,
 * or the header's base64) and shows the listing it would produce.
 *
 * Both judge the resource as a catalog with the default setting does, which lists only public hosts;
 * `--discovery-allow-loopback` judges it as a self-hosted testnet catalog run with
 * `DISCOVERY_ALLOW_LOOPBACK=true` does. `--allow-http` and `--allow-private-network` only let the check
 * reach a seller on this machine; they never change the verdict.
 *
 * Both exit 0 when the resource would be cataloged and 3 when not; nothing is signed.
 *
 * `rail402 seller claim <G… address>` claims the account of the configured key for the access key in
 * `RAIL402_API_KEY`, so the facilitator settles `upto` payments to it for that access key only. It signs a
 * text message on this machine; it moves no funds and submits no transaction.
 */
export const seller: CommandHandler = {
  pays: false,
  run: (input) =>
    input.parsed.subcommand === "check"
      ? check(input)
      : input.parsed.subcommand === "claim"
        ? claim(input)
        : validate(input),
};

async function claim(input: CommandInput): Promise<CommandOutcome> {
  const { agent, apiKey, facilitatorUrl } = input.context;
  for (const name of ["method", "tool", "args", "discovery-allow-loopback"]) {
    if (input.parsed.flags[name] !== undefined) throw usage(`--${name} does not apply to seller claim.`);
  }
  if (facilitatorUrl === undefined)
    throw usage("Name the facilitator you settle through: --facilitator-url.");
  if (apiKey === undefined)
    throw usage("Set RAIL402_API_KEY to the access key your seller settles with; it is not taken as a flag.");
  if (agent.key === undefined) {
    throw paymentError("payment_signer_unavailable", {
      reason: "No key is configured: pass --key-file with the key of the payTo account.",
    });
  }
  const signer = await loadSigner(agent.key, {
    network: agent.network,
    allowUntagged: agent.allowUntaggedKey,
  });
  if (!(signer instanceof KeyHolder)) throw paymentError("payment_signer_unavailable");
  const address = input.parsed.positionals[0] ?? "";
  // The address is asked for so the wrong key file never claims another account.
  if (address !== signer.address)
    throw usage(
      `The configured key is ${signer.address}, not the account named; use that account's own key.`,
    );
  const { claimPayee } = await import("@rail402.dev/sdk/seller");
  const claimed = await claimPayee({
    facilitatorUrl,
    network: agent.network,
    apiKey,
    address,
    signMessage: signer.signMessage,
    fetch: input.deps.fetch,
    signal: input.signal,
  });
  return {
    result: claimed,
    human: () =>
      fields([
        ["claimed", claimed.address],
        ["network", claimed.network],
        ["facilitator", claimed.host],
        ["access key", claimed.keyId],
        ["moved", claimed.movedFromAnotherKey ? "from another access key" : "no"],
      ]),
  };
}

const MAX_FILE_BYTES = 65_536;

async function check(input: CommandInput): Promise<CommandOutcome> {
  const { flags } = input.parsed;
  const url = input.parsed.positionals[0] ?? "";
  const tool = stringFlag(flags, "tool");
  const method = methodFlag(input);
  const argsText = stringFlag(flags, "args");
  if (tool === undefined && argsText !== undefined) throw usage("--args applies to MCP tools; add --tool.");
  if (tool !== undefined && method !== undefined)
    throw usage("--method applies to HTTP resources, not MCP tools.");
  let args: unknown;
  if (argsText !== undefined) {
    try {
      args = JSON.parse(argsText) as unknown;
    } catch {
      throw usage("--args must be valid JSON.");
    }
    if (args === null || typeof args !== "object" || Array.isArray(args))
      throw usage("--args is a JSON object.");
  }
  const { agent, facilitatorUrl } = input.context;
  const discoveryAllowLoopback = loopbackCatalog(input);
  const { checkSellerOrigin } = await import("@rail402.dev/sdk/seller");
  const report = await checkSellerOrigin(url, {
    network: agent.network,
    rpcUrl: agent.rpcUrl,
    ...(facilitatorUrl === undefined ? {} : { facilitatorUrl }),
    ...(method === undefined ? {} : { method }),
    ...(tool === undefined ? {} : { toolName: tool }),
    ...(args === undefined ? {} : { arguments: args as Record<string, unknown> }),
    // Where the check may connect; the catalog's verdict follows discoveryAllowLoopback alone.
    allowLoopback: agent.egress.allowPrivateNetwork === "loopback",
    discoveryAllowLoopback,
    signal: input.signal,
  });
  return {
    result: report,
    exit: report.ok ? EXIT.ok : EXIT.refused,
    human: () => originText(report, discoveryAllowLoopback),
  };
}

async function validate(input: CommandInput): Promise<CommandOutcome> {
  const path = input.parsed.positionals[0] ?? "";
  const required = readPaymentRequired(path);
  const method = methodFlag(input);
  const discoveryAllowLoopback = loopbackCatalog(input);
  const { validateListing } = await import("@rail402.dev/sdk/seller");
  const report = await validateListing(required as Parameters<typeof validateListing>[0], {
    network: input.context.network,
    allowLoopback: discoveryAllowLoopback,
    ...(method === undefined ? {} : { method }),
  });
  return {
    result: report,
    exit: report.catalogable ? EXIT.ok : EXIT.refused,
    human: () => validationText(report, discoveryAllowLoopback),
  };
}

/** `--discovery-allow-loopback`: judge as a testnet catalog with DISCOVERY_ALLOW_LOOPBACK=true does. */
function loopbackCatalog(input: CommandInput): boolean {
  if (!booleanFlag(input.parsed.flags, "discovery-allow-loopback")) return false;
  if (input.context.network !== TESTNET) {
    throw usage(
      "--discovery-allow-loopback is for a self-hosted testnet catalog; a pubnet catalog lists public hosts only.",
    );
  }
  return true;
}

function methodFlag(input: CommandInput): HttpMethod | undefined {
  const text = stringFlag(input.parsed.flags, "method")?.toUpperCase();
  if (text === undefined) return undefined;
  if (!HTTP_METHODS.includes(text as HttpMethod))
    throw usage(`--method is one of ${HTTP_METHODS.join(", ")}.`);
  return text as HttpMethod;
}

/** A PaymentRequired from a file: JSON, or the base64 PAYMENT-REQUIRED header value. */
function readPaymentRequired(path: string): unknown {
  let text: string;
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error("not a small file");
    text = readFileSync(path, "utf8").trim();
  } catch {
    throw usage("rail402 seller validate needs a readable file of at most 64 KiB.");
  }
  const decoded = text.startsWith("{") ? text : Buffer.from(text, "base64").toString("utf8");
  let body: unknown;
  try {
    body = JSON.parse(decoded);
  } catch {
    throw usage("The file holds neither PaymentRequired JSON nor a base64 PAYMENT-REQUIRED header value.");
  }
  const shaped = body as { x402Version?: unknown; accepts?: unknown; resource?: unknown } | null;
  if (
    shaped === null ||
    typeof shaped !== "object" ||
    shaped.x402Version !== 2 ||
    !Array.isArray(shaped.accepts)
  ) {
    throw usage("The file is not an x402 version 2 PaymentRequired (x402Version 2 and an accepts list).");
  }
  if (shaped.resource === null || typeof shaped.resource !== "object") {
    throw usage("The PaymentRequired has no resource.");
  }
  return body;
}

function originText(report: OriginReport, discoveryAllowLoopback: boolean): string {
  const lines = [
    fields([
      ["resource", report.url],
      ["type", report.type],
      ["status", report.status === undefined ? undefined : String(report.status)],
      [
        "result",
        report.ok
          ? discoveryAllowLoopback
            ? "ok: a catalog with DISCOVERY_ALLOW_LOOPBACK=true would list it after a settlement"
            : "ok: the catalog would list it after a settlement"
          : "problems found",
      ],
      [
        "domain",
        report.domain === undefined
          ? undefined
          : `${report.domain.host} ${report.domain.claimsOwner ? "lists payTo in its stellar.toml" : "does not list payTo in a stellar.toml"}${
              report.domain.homeDomainMatches === undefined
                ? ""
                : report.domain.homeDomainMatches
                  ? "; payTo names it as its home_domain"
                  : "; payTo does not name it as its home_domain"
            }`,
      ],
    ]),
  ];
  if (report.validation !== undefined) lines.push(validationText(report.validation, discoveryAllowLoopback));
  for (const item of report.receivable ?? []) {
    const state =
      item.receivable === undefined ? "undecidable" : item.receivable ? "can receive" : "cannot receive";
    lines.push(`payTo ${clean(item.payTo, 120)} ${state} ${clean(item.asset, 120)}`);
  }
  for (const finding of report.findings)
    lines.push(`finding: ${clean(finding.code, 64)}: ${clean(finding.reason)}`);
  return lines.join("\n");
}

function validationText(report: ValidationReport, discoveryAllowLoopback: boolean): string {
  const lines = [
    report.catalogable
      ? discoveryAllowLoopback
        ? "catalog: would be listed by a catalog with DISCOVERY_ALLOW_LOOPBACK=true (the hosted catalog lists public hosts only)"
        : "catalog: would be listed"
      : `catalog: would not be listed: ${clean(report.code ?? "unknown", 64)}: ${clean(report.reason ?? "")}`,
  ];
  if (report.code === "bazaar_resource_unsafe" && !discoveryAllowLoopback) {
    lines.push(
      "hint: the hosted catalog lists public hosts only; a self-hosted testnet catalog run with DISCOVERY_ALLOW_LOOPBACK=true also lists loopback hosts: judge against one with --discovery-allow-loopback",
    );
  }
  if (report.preview !== undefined) {
    const { preview } = report;
    lines.push(
      fields([
        ["listing", `${preview.type} ${preview.method ?? preview.toolName ?? ""}`.trim()],
        ["resource", preview.resource],
        ["route", preview.routeTemplate],
        ["payTo", preview.payTo],
        ["price", `${preview.amount} base units of ${preview.asset}`],
      ]),
    );
  }
  if (report.dropped.length > 0)
    lines.push(`dropped by the catalog: ${report.dropped.map((item) => clean(item)).join(", ")}`);
  for (const item of report.lint)
    lines.push(`advice: ${clean(item.code, 64)} at ${clean(item.path)}: ${clean(item.reason)}`);
  return lines.join("\n");
}
