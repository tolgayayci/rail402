/**
 * The SDK's PaymentError, the rail402-mcp tool error and the rail402 command line's error object say
 * the same thing about every failure: whether to retry, and whether money may have moved. A refused
 * payment is checked with every code in the registry snapshot as the facilitator's code: a seller's word
 * never makes it retryable.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EgressError, egressCodes, type EgressCode } from "@rail402.dev/safe-fetch";
import { agentCodes, paymentError, type AgentCode, type PaymentError } from "@rail402.dev/sdk";
import { errorFrom } from "@rail402.dev/mcp";
import { EXIT, exitStatusFor, failureFrom } from "@rail402.dev/cli";
import { REPO_ROOT } from "../src/evidence.ts";

const snapshot = JSON.parse(
  readFileSync(join(REPO_ROOT, "apps/rail402/test/codes.snapshot.json"), "utf8"),
) as { codes: Record<string, unknown> };
const registry = Object.keys(snapshot.codes).sort();

/** What each surface reports for `error`. */
function surfaces(error: PaymentError | EgressError) {
  const mcp = errorFrom(error, true);
  const cli = failureFrom(error, true);
  return {
    sdk: error instanceof EgressError ? undefined : { retryable: error.retryable, paid: error.paid },
    mcp: { retryable: mcp.retryable, paid: mcp.paid },
    cli: { retryable: cli.retryable, paid: cli.paid },
    exit: exitStatusFor(cli),
  };
}

const refused = (code: string | undefined) =>
  paymentError("payment_rejected", {
    details: { upstream: { reason: "settlement failed", ...(code === undefined ? {} : { code }) } },
  });

describe("retryable and paid across the SDK, rail402-mcp and the CLI", () => {
  it("reports a refused payment as unknown and never retryable, for every registered code and none", () => {
    for (const code of [...registry, undefined]) {
      const seen = surfaces(refused(code));
      expect(seen.sdk, String(code)).toEqual({ retryable: false, paid: "unknown" });
      expect(seen.mcp, String(code)).toEqual(seen.sdk);
      expect(seen.cli, String(code)).toEqual(seen.sdk);
      expect(seen.exit, String(code)).toBe(EXIT.paid);
    }
  });

  it("agrees on every SDK code and every egress error", () => {
    for (const code of Object.keys(agentCodes)) {
      const seen = surfaces(paymentError(code as AgentCode));
      expect(seen.mcp, code).toEqual(seen.sdk);
      expect(seen.cli, code).toEqual(seen.sdk);
    }
    for (const [code, spec] of Object.entries(egressCodes)) {
      const seen = surfaces(new EgressError(code as EgressCode, "connect"));
      expect(seen.mcp, code).toEqual({ retryable: spec.retryable, paid: "none" });
      expect(seen.cli, code).toEqual(seen.mcp);
    }
  });
});
