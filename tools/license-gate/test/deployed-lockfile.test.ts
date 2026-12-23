import { describe, expect, it } from "vitest";
import { lockedPackages, unlocked } from "../src/deployed-lockfile.ts";

const lockfile = (packages: Record<string, string>) =>
  [
    "lockfileVersion: '9.0'",
    "",
    "packages:",
    "",
    ...Object.entries(packages).flatMap(([name, resolution]) => [
      `  ${name.startsWith("@") ? `'${name}'` : name}:`,
      `    resolution: {${resolution}}`,
      "    engines: {node: '>=18'}",
      "",
    ]),
    "snapshots:",
    "",
    "  ignored@1.0.0: {}",
  ].join("\n");

const repository = lockfile({
  "@x402/core@2.30.0": "integrity: sha512-core==",
  "express@5.3.0": "integrity: sha512-express==",
});

describe("the dependencies an image deploys", () => {
  it("reads each package with its integrity from the packages section only", () => {
    expect([...lockedPackages(repository)]).toEqual([
      ["@x402/core@2.30.0", "sha512-core=="],
      ["express@5.3.0", "sha512-express=="],
    ]);
  });

  it("accepts a subset of the lockfile and the workspace's own packages", () => {
    const deployed = lockfile({
      "express@5.3.0": "integrity: sha512-express==",
      "@rail402.dev/sdk@file:packages/sdk": "directory: packages/sdk, type: directory",
    });
    expect(unlocked(repository, deployed)).toEqual([]);
  });

  it("refuses another version, other content and a package without a hash", () => {
    const deployed = lockfile({
      "express@5.3.1": "integrity: sha512-newer==",
      "@x402/core@2.30.0": "integrity: sha512-changed==",
      "left@1.0.0": "tarball: https://example.com/left.tgz",
    });
    expect(unlocked(repository, deployed)).toEqual([
      "express@5.3.1 is not in the repository's lockfile",
      "@x402/core@2.30.0 has another integrity hash",
      "left@1.0.0 has no integrity hash",
    ]);
  });
});
