import {
  Address,
  Keypair,
  Networks,
  TransactionBuilder,
  hash,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { assertOwnTransfer } from "../src/network.ts";
import { buildTransfer } from "../src/transfers.ts";

/** Whether the transfer's authorization entry is signed by `payer` for the network of `passphrase`. */
function signedFor(transaction: string, payer: Keypair, passphrase: string): boolean {
  const built = TransactionBuilder.fromXDR(transaction, passphrase) as Transaction;
  const operation = built.operations[0] as { auth?: xdr.SorobanAuthorizationEntry[] };
  const entry = operation.auth?.[0];
  if (entry === undefined) throw new Error("no authorization entry");
  const credentials = entry.credentials().address();
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(Buffer.from(passphrase)),
      nonce: credentials.nonce(),
      signatureExpirationLedger: credentials.signatureExpirationLedger(),
      invocation: entry.rootInvocation(),
    }),
  );
  const signature = credentials.signature().vec()?.[0]?.map()?.[1]?.val().bytes();
  if (signature === undefined) throw new Error("no signature");
  return payer.verify(hash(preimage.toXDR()), signature);
}

describe("the entries a simulation returns", () => {
  it("are signed only when they are the transfer that was asked for", async () => {
    const payer = Keypair.random();
    const entryOf = async (options: Parameters<typeof buildTransfer>[0]) => {
      const { xdr: envelope } = await buildTransfer(options);
      const { operations } = TransactionBuilder.fromXDR(envelope, Networks.TESTNET) as Transaction;
      const [entry] = (operations[0] as { auth?: xdr.SorobanAuthorizationEntry[] }).auth ?? [];
      if (entry === undefined) throw new Error("no authorization entry");
      return entry;
    };
    const entry = await entryOf({ payer });
    const call = entry.rootInvocation().function().contractFn();
    const [from, to, amount] = call.args();
    if (from === undefined || to === undefined || amount === undefined) throw new Error("no arguments");
    const transfer = {
      contract: Address.fromScAddress(call.contractAddress()).toString(),
      from: String(scValToNative(from)),
      to: String(scValToNative(to)),
      amount: String(scValToNative(amount)),
    };
    expect(() => {
      assertOwnTransfer(entry, transfer);
    }).not.toThrow();
    expect(() => {
      assertOwnTransfer(entry, { ...transfer, amount: `${transfer.amount}0` });
    }).toThrow(/something other than the transfer/);
    const nested = await entryOf({ payer, subInvocation: true });
    expect(() => {
      assertOwnTransfer(nested, transfer);
    }).toThrow(/something other than the transfer/);
  });
});

describe("an offline transfer", () => {
  it("is signed for testnet by default, and for the network it is given", async () => {
    const payer = Keypair.random();
    const testnet = await buildTransfer({ payer });
    expect(signedFor(testnet.xdr, payer, Networks.TESTNET)).toBe(true);
    expect(signedFor(testnet.xdr, payer, Networks.PUBLIC)).toBe(false);
    const pubnet = await buildTransfer({ payer, passphrase: Networks.PUBLIC });
    expect(signedFor(pubnet.xdr, payer, Networks.PUBLIC)).toBe(true);
    expect(signedFor(pubnet.xdr, payer, Networks.TESTNET)).toBe(false);
  });
});
