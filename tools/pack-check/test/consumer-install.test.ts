/**
 * pack-check installs the tarballs with npm, which resolves their dependencies from the registry, and
 * then runs the installed code: neither npm nor that code may see this process's environment, and no
 * dependency's install script may run.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");

describe("the consumer install", () => {
  it("runs npm with install scripts off and the allow-listed toolchain environment only", () => {
    expect(source).toMatch(/"install",\s*\.\.\.NPM_INSTALL_FLAGS,/);
    expect(source).toMatch(/const npmEnv = \{\s*\.\.\.toolchainEnvironment\(process\.env\),/);
    expect(source).not.toContain("...process.env");
  });

  it("runs every entry point, bin and the compiler in the consumer project with a path and a home only", () => {
    expect(source).toMatch(/const consumerEnv = \{ PATH: process\.env\["PATH"\] \?\? "", HOME: home \};/);
    // Everything that runs in the consumer project is started by `launch`, with one of the two environments.
    expect(source).toMatch(/const started = launch\(command, commandArgs, consumerEnv\);/);
    expect(source).toMatch(/const npm = launch\(\s*"npm",\s*\[[^\]]*\],\s*npmEnv,\s*\);/);
    const environments = [...source.matchAll(/cwd: project,?\s*(?:env: ([\w.]+))?/g)].map(
      (match) => match[1],
    );
    expect(environments).toEqual(["started.env", "npm.env"]);
  });

  it("starts them in a sandbox that writes to the consumer project only, and needs it in CI and for release evidence", () => {
    expect(source).toMatch(/const options = \{ root: ROOT, work: project \};/);
    expect(source).toMatch(
      /if \(args\.write \|\| process\.env\["CI"\] !== undefined\) \{\s*throw new CheckFailed/,
    );
    expect(source).toContain("its tarball changed while it was tested");
  });
});
