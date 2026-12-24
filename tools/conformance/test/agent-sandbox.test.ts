/** The sandbox for registry code: what a command in it can read and write. Needs unprivileged namespaces. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeWork, sandboxAvailable, sandboxCommand, sandboxEnvironment } from "../src/agent-sandbox.ts";

const base = mkdtempSync(join(tmpdir(), "rail402-sandbox-test-"));
const [root, work, home] = ["checkout", "work", "home"].map((name) => join(base, name)) as [
  string,
  string,
  string,
];
for (const directory of [root, work, join(home, "bin")]) mkdirSync(directory, { recursive: true });
spawnSync("git", ["init", "-q", root]);
writeFileSync(join(root, ".gitignore"), ".env\n");
writeFileSync(join(root, ".env"), "ignored-secret");
writeFileSync(join(root, "tracked.txt"), "tracked");
writeFileSync(join(home, "bin/private-script"), "home-secret");
const masked = join(base, "masked.key");
writeFileSync(masked, "masked-secret");

const options = { root, work, home, masks: [masked] };
const available = sandboxAvailable(options);
if (!available.ok && process.env["CI"] !== undefined)
  throw new Error(`no sandbox in CI: ${available.reason}`);

/** Runs a shell script in the sandbox, with the hidden home's directory on PATH. */
const inside = (script: string) => {
  const { command, args } = sandboxCommand(options, "/bin/sh", ["-c", script]);
  const path = `${process.env["PATH"] ?? ""}:${join(home, "bin")}`;
  return spawnSync(command, args, { encoding: "utf8", env: sandboxEnvironment({ PATH: path }, work) });
};

describe.skipIf(!available.ok)("the sandbox for registry code", () => {
  afterAll(() => {
    removeWork(work);
    removeWork(base);
  });

  it("hides ignored files, masked files and the home directory, and shows the checkout", () => {
    const run = inside(
      `cat tracked.txt; cat .env '${masked}' '${join(home, "bin/private-script")}'; ls -A '${home}'`,
    );
    expect(run.stdout).toBe("tracked");
    expect(run.stderr + run.stdout).not.toMatch(/ignored-secret|masked-secret|home-secret/);
  });

  it("keeps every write in the work directory", () => {
    const outside = join(base, "outside.txt");
    const run = inside(`echo changed >tracked.txt; cat tracked.txt; echo made >'${work}/made.txt';
      echo x >'${outside}'; echo x >/usr/rail402-sandbox-test; mount -o remount,rw /; echo end`);
    expect(run.stdout).toBe("changed\nend\n");
    expect(readFileSync(join(root, "tracked.txt"), "utf8")).toBe("tracked");
    expect(readFileSync(join(work, "made.txt"), "utf8")).toBe("made\n");
    expect(existsSync(outside)).toBe(false);
    expect(existsSync("/usr/rail402-sandbox-test")).toBe(false);
  });

  it("shows the command its own processes only", () => {
    const run = inside(`[ -d /proc/${String(process.pid)} ] && echo seen; echo end`);
    expect(run.stdout).toBe("end\n");
  });
});
