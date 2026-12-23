import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { parseQuery } from "../src/constraints.ts";

const SYMBOLS = new Set(["USDC", "XLM"]);

describe("parseQuery", () => {
  it("drops separators left at either end of the text", () => {
    expect(parseQuery(" , ,weather , forecast, ,", SYMBOLS).text).toBe("weather, forecast");
    expect(parseQuery(", , ,", SYMBOLS).text).toBe("");
  });

  it("reads a long run of separators in linear time", () => {
    for (const query of [
      `${",".repeat(1_999)}x`,
      `x${" ,".repeat(999)}x`,
      `x${",".repeat(1_998)}x`,
      " ".repeat(2_000),
      `${", ".repeat(999)}xy`,
    ]) {
      const started = performance.now();
      parseQuery(query, SYMBOLS);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });
});
