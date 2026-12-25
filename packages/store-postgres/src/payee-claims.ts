import { sql, type Kysely } from "kysely";
import type { Database } from "./database.ts";

/** An account whose `upto` payments one access key settles. */
export interface PayeeClaimRow {
  readonly network: string;
  readonly address: string;
  readonly keyId: string;
  readonly signedAt: Date;
}

export type PayeeClaimOutcome =
  /** `previousKeyId` is the key that held the account before, when it was another one. */
  | { readonly kind: "claimed"; readonly previousKeyId?: string }
  /** The account signed a newer claim, or its claim was released after this one was signed. */
  | { readonly kind: "stale" }
  /** The key holds `maxPerKey` accounts on this network already. */
  | { readonly kind: "limit_reached" };

/** Serialises the claims of one key across replicas, so its limit holds. */
const CLAIM_LOCK = 0x70_61_79_65; // "paye": the two-part advisory lock takes 32-bit numbers

/** How long a released claim's row is kept: longer than any signature stays acceptable. */
const RELEASED_KEPT = sql`interval '1 day'`;

/**
 * Which access key settles the `upto` payments to an account. Read on every such settlement and never
 * cached: a stale answer would let another caller name the amount.
 */
export class PostgresPayeeClaims {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  /** The id of the key that holds `address`, or undefined when no key does. */
  async holder(network: string, address: string): Promise<string | undefined> {
    const row = await this.db
      .selectFrom("payee_claims")
      .select("key_id")
      .where("network", "=", network)
      .where("address", "=", address)
      .executeTakeFirst();
    return row?.key_id ?? undefined;
  }

  /** The accounts a key holds, by network and address. */
  async list(keyId: string): Promise<PayeeClaimRow[]> {
    const rows = await this.db
      .selectFrom("payee_claims")
      .select(["network", "address", "signed_at"])
      .where("key_id", "=", keyId)
      .orderBy("network")
      .orderBy("address")
      .execute();
    return rows.map((row) => ({
      network: row.network,
      address: row.address,
      keyId,
      signedAt: row.signed_at,
    }));
  }

  /**
   * Gives `address` to the key its signature names, taking it from the key that held it. Only a claim
   * signed later than the last one counts, so a signature seen before cannot undo a newer one.
   */
  async claim(claim: PayeeClaimRow, limits: { readonly maxPerKey: number }): Promise<PayeeClaimOutcome> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(${CLAIM_LOCK}::int, hashtext(${claim.keyId}))`.execute(trx);
      await trx
        .deleteFrom("payee_claims")
        .where("key_id", "is", null)
        .where("signed_at", "<", sql<Date>`now() - ${RELEASED_KEPT}`)
        .execute();
      const others = await trx
        .selectFrom("payee_claims")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("key_id", "=", claim.keyId)
        .where("network", "=", claim.network)
        .where("address", "!=", claim.address)
        .executeTakeFirstOrThrow();
      if (Number(others.count) >= limits.maxPerKey) return { kind: "limit_reached" };
      // The row's lock orders two keys claiming one account; the condition is checked under it.
      const before = await trx
        .selectFrom("payee_claims")
        .select("key_id")
        .where("network", "=", claim.network)
        .where("address", "=", claim.address)
        .forUpdate()
        .executeTakeFirst();
      const written = await trx
        .insertInto("payee_claims")
        .values({
          network: claim.network,
          address: claim.address,
          key_id: claim.keyId,
          signed_at: claim.signedAt,
        })
        .onConflict((conflict) =>
          conflict
            .columns(["network", "address"])
            .doUpdateSet((eb) => ({
              key_id: eb.ref("excluded.key_id"),
              signed_at: eb.ref("excluded.signed_at"),
            }))
            .whereRef("payee_claims.signed_at", "<", "excluded.signed_at"),
        )
        .returning("key_id")
        .executeTakeFirst();
      if (written === undefined) return { kind: "stale" };
      const previous = before?.key_id ?? undefined;
      return {
        kind: "claimed",
        ...(previous === undefined || previous === claim.keyId ? {} : { previousKeyId: previous }),
      };
    });
  }

  /** Gives up an account `keyId` holds: any caller may settle for it again. Returns whether it held it. */
  async release(network: string, address: string, keyId: string): Promise<boolean> {
    const result = await this.db
      .updateTable("payee_claims")
      .set({ key_id: null, signed_at: sql<Date>`greatest(now(), signed_at)` })
      .where("network", "=", network)
      .where("address", "=", address)
      .where("key_id", "=", keyId)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  }
}
