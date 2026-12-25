import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { payeeClaimMessage, signMessage, verifySignedMessage, type PayeeClaim } from "@rail402.dev/stellar";

const keypair = Keypair.fromSecret("SAKICEVQLYWGSOJS4WW7HZJWAHZVEEBS527LHK5V4MLJALYKICQCJXMW");

describe("SEP-53 signed messages", () => {
  // The three test cases of the SEP.
  it.each<[string, string | Uint8Array, string]>([
    [
      "ASCII",
      "Hello, World!",
      "fO5dbYhXUhBMhe6kId/cuVq/AfEnHRHEvsP8vXh03M1uLpi5e46yO2Q8rEBzu3feXQewcQE5GArp88u6ePK6BA==",
    ],
    [
      "Japanese",
      "こんにちは、世界！",
      "CDU265Xs8y3OWbB/56H9jPgUss5G9A0qFuTqH2zs2YDgTm+++dIfmAEceFqB7bhfN3am59lCtDXrCtwH2k1GBA==",
    ],
    [
      "binary",
      Buffer.from("2zZDP1sa1BVBfLP7TeeMk3sUbaxAkUhBhDiNdrksaFo=", "base64"),
      "VA1+7hefNwv2NKScH6n+Sljj15kLAge+M2wE7fzFOf+L0MMbssA1mwfJZRyyrhBORQRle10X1Dxpx+UOI4EbDQ==",
    ],
  ])("signs and verifies the standard's %s message", (_name, message, signature) => {
    expect(signMessage(keypair, message)).toBe(signature);
    expect(verifySignedMessage(keypair.publicKey(), message, signature)).toBe(true);
  });

  it("refuses another message, another account, a bare signature and malformed input", () => {
    const signature = signMessage(keypair, "a");
    const address = keypair.publicKey();
    expect(verifySignedMessage(address, "b", signature)).toBe(false);
    expect(verifySignedMessage(Keypair.random().publicKey(), "a", signature)).toBe(false);
    // Signed without the standard's prefix, as a transaction hash would be.
    const bare = Buffer.from(keypair.sign(Buffer.from("a"))).toString("base64");
    expect(verifySignedMessage(address, "a", bare)).toBe(false);
    for (const malformed of ["", "AAAA", signature.slice(0, -2), `${signature}\n`])
      expect(verifySignedMessage(address, "a", malformed)).toBe(false);
    expect(verifySignedMessage("not-an-address", "a", signature)).toBe(false);
  });
});

it("names in a payee claim everything the claim binds", () => {
  const claim: PayeeClaim = {
    host: "mainnet.example.org",
    network: "stellar:pubnet",
    address: keypair.publicKey(),
    keyId: "gh-1",
    signedAt: "2026-12-25T12:00:00.000Z",
  };
  const message = payeeClaimMessage(claim);
  const changes: Partial<PayeeClaim>[] = [
    { host: "other.example.org" },
    { network: "stellar:testnet" },
    { address: Keypair.random().publicKey() },
    { keyId: "gh-2" },
    { signedAt: "2026-12-25T12:00:00.001Z" },
  ];
  for (const change of changes) expect(payeeClaimMessage({ ...claim, ...change })).not.toBe(message);
});
