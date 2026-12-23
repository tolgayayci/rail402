/**
 * Checks that an image's production dependencies are the ones the repository locked.
 *
 *   node tools/license-gate/src/deployed-lockfile.ts pnpm-lock.yaml /out
 *
 * `pnpm deploy --legacy` resolves the dependencies again without enforcing the shared lockfile, and
 * records what it installed in the deployed folder's own lockfile. Every package there must be in the
 * repository's lockfile with the same integrity hash; otherwise the build stops. Uses only Node.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** `name@version` → integrity, from the `packages` section of a pnpm lockfile. */
export function lockedPackages(lockfile: string): Map<string, string> {
  const packages = new Map<string, string>();
  let inside = false;
  let current: string | undefined;
  for (const line of lockfile.split("\n")) {
    if (/^\S/.test(line)) inside = line.trimEnd() === "packages:";
    if (!inside) continue;
    const key = /^ {2}'?([^' ][^']*?)'?:\s*$/.exec(line);
    if (key !== null) {
      current = key[1] ?? "";
      packages.set(current, "");
      continue;
    }
    const integrity = /^ {4}resolution: \{.*\bintegrity: ([^,}\s]+)/.exec(line);
    if (integrity !== null && current !== undefined) packages.set(current, integrity[1] ?? "");
  }
  return packages;
}

/** What `deployed` installed that `repository` does not lock, one line each. Workspace packages have no hash. */
export function unlocked(repository: string, deployed: string): string[] {
  const locked = lockedPackages(repository);
  const problems: string[] = [];
  for (const [name, integrity] of lockedPackages(deployed)) {
    if (/@(?:file|link):/.test(name)) continue;
    if (integrity === "") problems.push(`${name} has no integrity hash`);
    else if (!locked.has(name)) problems.push(`${name} is not in the repository's lockfile`);
    else if (locked.get(name) !== integrity) problems.push(`${name} has another integrity hash`);
  }
  return problems;
}

if (import.meta.main) {
  const [repository, folder] = process.argv.slice(2);
  if (repository === undefined || folder === undefined) {
    process.stderr.write("usage: deployed-lockfile.ts <pnpm-lock.yaml> <deployed folder>\n");
    process.exit(2);
  }
  const deployed = readFileSync(join(folder, "node_modules/.pnpm/lock.yaml"), "utf8");
  const count = lockedPackages(deployed).size;
  const problems = unlocked(readFileSync(repository, "utf8"), deployed);
  if (count === 0) problems.push("the deployed folder records no packages");
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  if (problems.length > 0) process.exit(1);
  process.stdout.write(`${String(count)} deployed packages match the lockfile\n`);
}
