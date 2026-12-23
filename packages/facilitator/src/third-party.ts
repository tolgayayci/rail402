import {
  Address,
  FeeBumpTransaction,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { SETTLED_EVENT } from "@rail402.dev/upto";
import {
  addressCredentialsOf,
  authorizationEntriesIn,
  consumedNonceIn,
  recordedUptoSettlement,
} from "@rail402.dev/stellar";
import type { SettlementRecord } from "./ledger.ts";

/**
 * Front-running reconciliation.
 *
 * A payer's signed authorization is visible to anyone who sees the settlement transaction before it
 * lands, and nothing stops them from copying the authorization entry into a transaction of their
 * own. If that copy lands first, the payment still happens exactly as the payer signed it — the
 * same transfer, the same nonce — but Rail402's own transaction then fails on the consumed nonce.
 * The payment did settle, so answering "failed" would make the seller refuse a buyer who paid.
 *
 * `findThirdPartySettlement` proves such a landing from the chain alone:
 * 1. the payer's nonce entry exists, and the ledger that last modified it (the one that consumed the
 *    nonce) closed no earlier than Rail402 was asked to settle, so the authorization was not already
 *    spent before the request arrived;
 * 2. a successful transaction in that ledger consumed that nonce: its metadata creates the nonce entry;
 * 3. every authorization entry that transaction carries for the payer and nonce, of any address
 *    credential kind, has the same expiration ledger and a root invocation byte-equal to the one the
 *    payer signed. The host ignores entries nothing required, so an entry that is only listed proves
 *    nothing: beside another entry with the same nonce, it cannot be told which one was used;
 * 4. that transaction emitted the matching `transfer` event from the asset contract (`exact`), or
 *    the settlement contract's `upto_settled` event for the signed terms (`upto`).
 * One transaction can settle several payments, each with a nonce of its own that it consumed.
 *
 * The transaction that consumed the nonce can also prove that the payment never happened: when none of
 * its entries for the nonce is the signed one, or every matching event in it belongs to another nonce
 * of the payer that it consumed for the same terms, the payer spent the authorization on something else
 * (`consumed_unpaid`), and no other transaction can use it any more.
 *
 * Anything short of proof leaves the settlement failed, but only when the reads that fell short
 * came from an RPC that had ingested the ledgers they speak for: an unconsumed nonce read below the
 * caller's `floor`, or a scan of the consuming ledger by an RPC that has not reached it, is
 * `rpc_behind` and proves nothing.
 *
 * An `upto` authorization leaves the amount to the settlement authority, so the transaction found may
 * have settled a different amount than Rail402's own; the amount it settled is reported.
 */

/** The payer's signed authorization and the transfer it covers, from a recorded settlement envelope. */
export interface SignedAuthorization {
  readonly payer: string;
  readonly nonce: bigint;
  readonly signatureExpirationLedger: number;
  /** XDR of the authorized root invocation: exactly what the payer signed. */
  readonly rootInvocation: Buffer;
  readonly asset: string;
  readonly to: string;
  /** The amount the recorded settlement moves. */
  readonly amount: bigint;
  /** The settlement contract and the signed terms its event repeats, for an `upto` authorization. */
  readonly upto?: {
    readonly contract: string;
    readonly facilitator: string;
    readonly maxAmount: bigint;
  };
}

export interface ThirdPartySettlement {
  readonly hash: string;
  readonly ledger: number;
  /** The amount that transaction moved from the payer to payTo. */
  readonly amount: bigint;
}

/** Why no third-party settlement was accepted, for logs. */
export type ThirdPartyMiss =
  | "no_authorization"
  | "nonce_not_consumed"
  | "consumed_before_request"
  | "ledger_not_retained"
  | "no_matching_transaction"
  /** The transaction that consumed the nonce is known, and it did not make the payment. */
  | "consumed_unpaid"
  /** The transaction that consumed the nonce lists several entries with it: which one it used is unknown. */
  | "consumed_ambiguously"
  /** A read that fell short came from an RPC behind the ledger it had to cover: nothing is proven. */
  | "rpc_behind";

export type ThirdPartyResult =
  | { readonly found: true; readonly settlement: ThirdPartySettlement }
  | {
      readonly found: false;
      readonly miss: ThirdPartyMiss;
      /** The latest ledger of the RPC that read the payer's nonce unused, when the search ended there. */
      readonly nonceReadLedger?: number;
    };

/** Transactions requested per `getTransactions` page while scanning one ledger. */
const PAGE_LIMIT = 200;
/**
 * How far the clock that recorded the request may run ahead of the ledgers' close times. A nonce read
 * unused by the settlement's own simulation was not consumed before it, so the margin admits nothing.
 */
const CLOCK_SKEW_SECONDS = 60;
/** Pages scanned at most; a ledger never holds more transactions than this covers. */
const MAX_PAGES = 25;

/** The payer's authorization entry inside a recorded settlement envelope. */
export function signedAuthorizationOf(
  record: SettlementRecord,
  passphrase: string,
): SignedAuthorization | undefined {
  if (record.envelopeXdr === undefined) return undefined;
  const envelope = TransactionBuilder.fromXDR(record.envelopeXdr, passphrase);
  const inner: Transaction = envelope instanceof FeeBumpTransaction ? envelope.innerTransaction : envelope;
  const operation = inner.operations[0];
  if (operation?.type !== "invokeHostFunction") return undefined;
  const payer = record.key.payer;
  const nonce = BigInt(record.key.nonce);
  const upto = record.scheme === "upto" ? recordedUptoSettlement(record.envelopeXdr, passphrase) : undefined;
  if (record.scheme === "upto" && upto === undefined) return undefined;
  for (const entry of operation.auth ?? []) {
    const credentials = addressCredentialsOf(entry);
    if (credentials === undefined) continue;
    if (Address.fromScAddress(credentials.address()).toString() !== payer) continue;
    if (credentials.nonce().toBigInt() !== nonce) continue;
    const root = entry.rootInvocation();
    const fn = root.function();
    if (fn.switch() !== xdr.SorobanAuthorizedFunctionType.sorobanAuthorizedFunctionTypeContractFn()) {
      return undefined;
    }
    const call = fn.contractFn();
    if (upto !== undefined) {
      return {
        payer,
        nonce,
        signatureExpirationLedger: credentials.signatureExpirationLedger(),
        rootInvocation: root.toXDR(),
        asset: upto.terms.token,
        to: upto.terms.recipient,
        amount: upto.amount,
        upto: {
          contract: upto.contract,
          facilitator: upto.terms.facilitator,
          maxAmount: upto.terms.maxAmount,
        },
      };
    }
    const [, to, amount] = call.args();
    if (call.functionName().toString() !== "transfer" || to === undefined || amount === undefined) {
      return undefined;
    }
    return {
      payer,
      nonce,
      signatureExpirationLedger: credentials.signatureExpirationLedger(),
      rootInvocation: root.toXDR(),
      asset: Address.fromScAddress(call.contractAddress()).toString(),
      to: String(scValToNative(to)),
      amount: scValToNative(amount) as bigint,
    };
  }
  return undefined;
}

/** The ledger key of the temporary entry that marks a payer's authorization nonce as consumed. */
export function nonceLedgerKey(payer: string, nonce: bigint): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(payer).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: xdr.Int64.fromString(nonce.toString()) })),
      durability: xdr.ContractDataDurability.temporary(),
    }),
  );
}

/**
 * Looks for the successful transaction that consumed the payer's authorization of `record`, exactly
 * as signed. See the module comment for what counts as proof. It can be Rail402's own envelope
 * (`record.transactionHash`) when the RPC that answered NOT_FOUND for it lagged: callers tell the two
 * apart. `floor` is the ledger by which the nonce must have been consumed if it ever was (for a failed
 * settlement, the ledger it failed in): an unconsumed nonce read below it is `rpc_behind`.
 */
export async function findThirdPartySettlement(
  server: rpc.Server,
  record: SettlementRecord,
  passphrase: string,
  floor?: number,
): Promise<ThirdPartyResult> {
  const signed = signedAuthorizationOf(record, passphrase);
  if (signed === undefined) return { found: false, miss: "no_authorization" };

  const { entries, latestLedger } = await server.getLedgerEntries(nonceLedgerKey(signed.payer, signed.nonce));
  const consumedIn = entries[0]?.lastModifiedLedgerSeq;
  if (consumedIn === undefined) {
    // Unconsumed at this read's ledger says nothing about the ledgers after it.
    const behind = floor !== undefined && !(latestLedger >= floor);
    return {
      found: false,
      miss: behind ? "rpc_behind" : "nonce_not_consumed",
      nonceReadLedger: latestLedger,
    };
  }

  const requestedAt = Math.floor(record.createdAt / 1_000);
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    let response: rpc.Api.GetTransactionsResponse;
    try {
      response = await server.getTransactions(
        cursor === undefined
          ? { startLedger: consumedIn, pagination: { limit: PAGE_LIMIT } }
          : { pagination: { cursor, limit: PAGE_LIMIT } },
      );
    } catch (error) {
      if (consumedIn < (await oldestLedger(server))) return { found: false, miss: "ledger_not_retained" };
      throw error;
    }
    // An RPC that has not ingested the consuming ledger lists none of its transactions.
    if (!(response.latestLedger >= consumedIn)) return { found: false, miss: "rpc_behind" };
    for (const transaction of response.transactions) {
      if (transaction.ledger > consumedIn) return { found: false, miss: "no_matching_transaction" };
      if (transaction.ledger < consumedIn) continue;
      if (closeSeconds(transaction.createdAt) < requestedAt - CLOCK_SKEW_SECONDS) {
        return { found: false, miss: "consumed_before_request" };
      }
      if (transaction.status !== rpc.Api.GetTransactionStatus.SUCCESS) continue;
      // Only one transaction can create the nonce entry: it decides, whatever it turns out to be.
      if (!consumedNonceIn(transaction, signed.payer, signed.nonce)) continue;
      const carried = carriedAuthorization(transaction.envelopeXdr, signed, signed.nonce);
      if (carried === "other") return { found: false, miss: "consumed_unpaid" };
      const amounts = settledAmounts(transaction, signed);
      if (carried === "ambiguous" && amounts.length <= sameTermsConsumed(transaction, signed)) {
        return { found: false, miss: "consumed_unpaid" };
      }
      const [amount] = amounts;
      if (carried === "ambiguous" || amount === undefined || amounts.some((other) => other !== amount)) {
        return { found: false, miss: "consumed_ambiguously" };
      }
      return { found: true, settlement: { hash: transaction.txHash, ledger: transaction.ledger, amount } };
    }
    if (response.transactions.length < PAGE_LIMIT || response.cursor === "") break;
    cursor = response.cursor;
  }
  return { found: false, miss: "no_matching_transaction" };
}

/** A close time in seconds; RPC answers can carry it as a decimal string despite the SDK's `number` type. */
function closeSeconds(value: number | string): number {
  return Number(value);
}

async function oldestLedger(server: rpc.Server): Promise<number> {
  return (await server.getHealth()).oldestLedger;
}

/**
 * Which authorization the envelope (fee bump unwrapped) of a transaction that consumed one of the
 * payer's nonces carries for it: only the signed one (`signed`), none that matches it (`other`), or both
 * (`ambiguous`). For another nonce of the payer, `signed` means that it authorizes the same terms. Entries are compared whatever kind of address
 * credentials they have: a V2 entry re-wrapped with delegated signers is still the payer's signature.
 */
function carriedAuthorization(
  envelope: xdr.TransactionEnvelope,
  signed: SignedAuthorization,
  nonce: bigint,
): "signed" | "other" | "ambiguous" {
  let matching = 0;
  let others = 0;
  for (const entry of authorizationEntriesIn(envelope, signed.payer, nonce)) {
    const sameInvocation = entry.rootInvocation().toXDR().equals(signed.rootInvocation);
    const sameExpiration =
      nonce !== signed.nonce ||
      addressCredentialsOf(entry)?.signatureExpirationLedger() === signed.signatureExpirationLedger;
    if (sameInvocation && sameExpiration) matching++;
    else others++;
  }
  if (matching === 0) return "other";
  return others === 0 ? "signed" : "ambiguous";
}

/**
 * How many other nonces of the payer the transaction certainly consumed for the same terms: each made a
 * matching event of its own, which cannot stand for the signed authorization's payment too.
 */
function sameTermsConsumed(transaction: rpc.Api.TransactionInfo, signed: SignedAuthorization): number {
  const nonces = new Set(
    authorizationEntriesIn(transaction.envelopeXdr, signed.payer).map((entry) =>
      addressCredentialsOf(entry)?.nonce().toBigInt(),
    ),
  );
  let consumed = 0;
  for (const nonce of nonces) {
    if (nonce === undefined || nonce === signed.nonce) continue;
    if (carriedAuthorization(transaction.envelopeXdr, signed, nonce) !== "signed") continue;
    if (consumedNonceIn(transaction, signed.payer, nonce)) consumed++;
  }
  return consumed;
}

/**
 * The amounts the transaction settled under the payer's terms, one for each matching event: the
 * `upto_settled` events of the signed settlement contract that repeat the signed terms, or the `exact`
 * transfers of the signed amount.
 */
function settledAmounts(transaction: rpc.Api.TransactionInfo, signed: SignedAuthorization): bigint[] {
  const amounts: bigint[] = [];
  for (const event of transaction.events.contractEventsXdr.flat()) {
    try {
      const amount = signed.upto === undefined ? transferredBy(event, signed) : uptoSettledBy(event, signed);
      if (amount !== undefined) amounts.push(amount);
    } catch {
      // An event that does not decode proves nothing.
    }
  }
  return amounts;
}

/** The amount of an `upto_settled` event for exactly the signed terms, otherwise undefined. */
function uptoSettledBy(event: xdr.ContractEvent, signed: SignedAuthorization): bigint | undefined {
  const { upto } = signed;
  if (upto === undefined || contractOf(event) !== upto.contract) return undefined;
  const body = event.body().v0();
  const [name, payer, recipient] = body.topics();
  if (name?.switch() !== xdr.ScValType.scvSymbol() || name.sym().toString() !== SETTLED_EVENT)
    return undefined;
  if (payer === undefined || recipient === undefined) return undefined;
  if (String(scValToNative(payer)) !== signed.payer) return undefined;
  if (String(scValToNative(recipient)) !== signed.to) return undefined;
  const data = scValToNative(body.data()) as Record<string, unknown>;
  const amount = data["amount"];
  return String(data["token"]) === signed.asset &&
    String(data["facilitator"]) === upto.facilitator &&
    data["max_amount"] === upto.maxAmount &&
    typeof amount === "bigint"
    ? amount
    : undefined;
}

/** The amount of a `transfer(payer → to, amount)` event of the signed asset and amount, otherwise undefined. */
function transferredBy(event: xdr.ContractEvent, signed: SignedAuthorization): bigint | undefined {
  if (contractOf(event) !== signed.asset) return undefined;
  const body = event.body().v0();
  const [name, from, to] = body.topics();
  if (name?.switch() !== xdr.ScValType.scvSymbol() || name.sym().toString() !== "transfer") return undefined;
  if (from === undefined || to === undefined) return undefined;
  if (String(scValToNative(from)) !== signed.payer || String(scValToNative(to)) !== signed.to)
    return undefined;
  const data = scValToNative(body.data()) as bigint | { amount?: bigint };
  const amount = typeof data === "bigint" ? data : data.amount;
  return amount === signed.amount ? amount : undefined;
}

function contractOf(event: xdr.ContractEvent): string | undefined {
  const contractId = event.contractId();
  return contractId === null
    ? undefined
    : Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(contractId)).toString();
}
