import { xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  LEDGER_XDR_MAX_DEPTH,
  LedgerDecodeError,
  decodeLedgerCloseMeta,
  decodeXdr,
  ledgerHeader,
  ledgerXdrType,
} from "../src/index.ts";
import { LEDGER_SLICE, ledgerMeta } from "./helpers.ts";

const nested = (levels: number): xdr.ScVal => {
  let value = xdr.ScVal.scvVoid();
  for (let level = 0; level < levels; level += 1) value = xdr.ScVal.scvVec([value]);
  return value;
};

/** A committed ledger that also evicts a contract data key holding a value `levels` deep. */
function deepLedger(levels: number): { sequence: number; base64: string } {
  const sequence = LEDGER_SLICE[0] ?? 0;
  const meta = ledgerMeta(sequence);
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: xdr.ScAddress.scAddressTypeContract(Buffer.alloc(32, 7) as unknown as xdr.ContractId),
      key: nested(levels),
      durability: xdr.ContractDataDurability.temporary(),
    }),
  );
  (meta.value() as unknown as { evictedKeys(): xdr.LedgerKey[] }).evictedKeys().push(key);
  return { sequence, base64: meta.toXDR("base64") };
}

describe("ledger XDR depth budget", () => {
  it("decodes ledgers holding values nested as deep as the network allows", () => {
    const { sequence, base64 } = deepLedger(300);
    expect(() => xdr.LedgerCloseMeta.fromXDR(base64, "base64")).toThrow(/depth/);
    expect(ledgerHeader(decodeLedgerCloseMeta(base64)).ledger).toBe(sequence);
  });

  it("keeps the budget finite", () => {
    expect(() => decodeLedgerCloseMeta(deepLedger(LEDGER_XDR_MAX_DEPTH).base64)).toThrow(LedgerDecodeError);
    expect(decodeXdr(xdr.ScVal, nested(LEDGER_XDR_MAX_DEPTH).toXDR("base64"))).toBeUndefined();
  });

  it("decodes values of the original type and leaves the SDK class unchanged", () => {
    const base64 = nested(300).toXDR("base64");
    const value = decodeXdr(xdr.ScVal, base64);
    expect(value).toBeInstanceOf(xdr.ScVal);
    expect(value?.toXDR("base64")).toBe(base64);
    expect(ledgerXdrType(xdr.ScVal)).toBe(ledgerXdrType(xdr.ScVal));
    expect(() => xdr.ScVal.fromXDR(base64, "base64")).toThrow(/depth/);
  });
});
