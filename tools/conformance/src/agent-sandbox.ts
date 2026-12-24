/**
 * A sandbox for third-party code a harness installs and runs: the packages under test and the
 * dependencies npm resolves for them (the live agent run, pack-check). `unshare` gives the command its
 * own user, mount and PID namespaces, in which:
 * - the whole file system is read-only, and only `work` is writable;
 * - the home directory, `/tmp`, `/var/tmp` and `/run` (with every user's session sockets) are empty,
 *   except for the checkout, `work` and the directories node, npm, pnpm and git run from;
 * - the checkout is writable for the command, but what it writes goes to `work` and never reaches the
 *   real one; files git ignores there, such as `.env`, are hidden unless a build needs them;
 * - every path in `masks` is unreadable;
 * - `/proc` holds only the command's own processes.
 * It runs as the caller's user in a nested user namespace, so it cannot undo any of this. The network is
 * shared, for npm and the RPC. Linux with util-linux 2.39 or later and unprivileged namespaces only.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";

/** The variable a sandboxed command finds set, so it does not try to open another sandbox. */
export const SANDBOXED = "RAIL402_SANDBOXED";

export interface SandboxOptions {
  /** The `unshare` binary (default: the one on PATH). */
  readonly unshare?: string;
  /** The checkout the command reads. */
  readonly root: string;
  /** An existing directory: the only one the command writes to. */
  readonly work: string;
  /** Files and directories the command must not see, wherever they are. */
  readonly masks?: readonly string[];
  /** The home directory to hide (default: this user's). */
  readonly home?: string;
}

const NAMESPACES = [
  "--user",
  "--map-root-user",
  "--mount",
  "--propagation",
  "private",
  "--pid",
  "--fork",
  "--kill-child",
  "--mount-proc",
  "--",
] as const;

/**
 * Runs as the mapped root of the new namespaces: `<uid> <gid> <home> <root> <work> <cwd>`, then
 * `keep:<path>` and `mask:<path>` entries, `--` and the command. Everything is staged under a tmpfs on
 * /mnt first, because the directories it comes from are covered afterwards.
 */
const SCRIPT = `
set -eu
uid=$1; gid=$2; home=$3; root=$4; work=$5; cwd=$6; shift 6
stage=/mnt
mkdir -p "$work/.sandbox/upper" "$work/.sandbox/index"
mount -t tmpfs -o mode=755 rail402-stage "$stage"
mkdir "$stage/root" "$stage/work" "$stage/keep"
mount --rbind "$root" "$stage/root"
mount --bind "$work" "$stage/work"
cat /etc/resolv.conf >"$stage/resolv.conf" 2>/dev/null || true
resolv=$(readlink -f /etc/resolv.conf || true)
n=0
for entry in "$@"; do
  case "$entry" in
    --) break ;;
    keep:*) n=$((n + 1)); mkdir "$stage/keep/$n"; mount --bind "\${entry#keep:}" "$stage/keep/$n" ;;
  esac
done
mount -o remount,bind,ro=recursive /
mount -o remount,bind,rw "$stage/work"
# The namespace's own /proc: the nested user namespace below writes its uid map there.
mount -o remount,bind,rw /proc
for dir in /run /var/tmp /tmp "$home"; do
  [ ! -d "$dir" ] || mount -t tmpfs -o mode=755,nosuid,nodev rail402-empty "$dir"
done
case "$resolv" in
  /run/*) mkdir -p "$(dirname "$resolv")"; cat "$stage/resolv.conf" >"$resolv" ;;
esac
n=0
for entry in "$@"; do
  case "$entry" in
    --) break ;;
    keep:*) n=$((n + 1)); path=\${entry#keep:}; mkdir -p "$path"; mount --bind "$stage/keep/$n" "$path" ;;
  esac
done
mkdir -p "$root"
mount -t overlay -o "userxattr,lowerdir=$stage/root,upperdir=$stage/work/.sandbox/upper,workdir=$stage/work/.sandbox/index" rail402-checkout "$root"
mkdir -p "$work"
mount --bind "$stage/work" "$work"
while [ "$1" != "--" ]; do
  case "$1" in
    mask:*)
      path=\${1#mask:}
      if [ -d "$path" ]; then mount -t tmpfs -o size=4k,mode=000,nosuid,nodev,noexec rail402-mask "$path"
      elif [ -e "$path" ]; then mount --bind /dev/null "$path"
      fi ;;
  esac
  shift
done
shift
mount -t tmpfs -o size=4k,mode=000,nosuid,nodev,noexec rail402-mask "$stage"
cd "$cwd"
exec unshare --user --map-user="$uid" --map-group="$gid" -- "$@"
`;

/** Ignored files a build or a run in the checkout needs; every other ignored path is hidden. */
const NEEDED = new Set(["node_modules", "dist", ".models", ".work", "target", "coverage"]);

const within = (path: string, directory: string) => path === directory || path.startsWith(`${directory}/`);

/** What git ignores in the checkout and no build needs: environment files, local notes, keys. */
function ignoredPaths(root: string): string[] {
  const listed = execFileSync(
    "git",
    ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return listed
    .split("\0")
    .map((path) => path.replace(/\/+$/, ""))
    .filter((path) => path !== "" && !path.endsWith(".tsbuildinfo"))
    .filter((path) => !path.split("/").some((part) => NEEDED.has(part)))
    .map((path) => join(root, path));
}

/** The commands a sandboxed run starts. Only their directories stay visible, not every one on PATH. */
const TOOLS = ["node", "npm", "npx", "pnpm", "git"];

/** The directories under `home` the toolchain runs from: node's own, those of `TOOLS`, and git's data. */
function toolchainPaths(home: string, root: string): string[] {
  const found = new Set<string>([dirname(dirname(realpathSync(process.execPath)))]);
  const path = (process.env["PATH"] ?? "").split(delimiter).filter((entry) => entry.startsWith("/"));
  for (const tool of TOOLS) {
    const file = path
      .map((entry) => join(entry, tool))
      .find((each) => existsSync(each) && statSync(each).isFile());
    if (file === undefined) continue;
    found.add(dirname(resolve(file)));
    found.add(dirname(realpathSync(file)));
  }
  // A linked worktree keeps its history in another directory.
  const git = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: root,
    encoding: "utf8",
  });
  if (git.status === 0) found.add(git.stdout.trim());
  const hidden = [home, "/tmp", "/var/tmp", "/run"];
  return [...found].filter(
    (path) =>
      hidden.some((directory) => path !== directory && within(path, directory)) && !within(path, root),
  );
}

/** The command line that runs `command` in the sandbox. */
export function sandboxCommand(
  options: SandboxOptions,
  command: string,
  args: readonly string[],
  cwd: string = options.root,
): { readonly command: string; readonly args: string[] } {
  const root = realpathSync(options.root);
  const work = realpathSync(options.work);
  const home = realpathSync(options.home ?? homedir());
  const keep = toolchainPaths(home, root);
  const masks = [...ignoredPaths(root), ...(options.masks ?? [])].map((path) => resolve(path));
  // A mask over a directory the command needs would hide that too: the caller names the file instead.
  const covering = masks.find((mask) => [root, work, ...keep].some((path) => within(path, mask)));
  if (covering !== undefined) throw new Error(`the sandbox cannot hide ${covering}: the run needs it`);
  return {
    command: options.unshare ?? "unshare",
    args: [
      ...NAMESPACES,
      "/bin/sh",
      "-c",
      SCRIPT,
      "rail402-sandbox",
      String(process.getuid?.() ?? 0),
      String(process.getgid?.() ?? 0),
      home,
      root,
      work,
      realpathSync(cwd),
      ...keep.map((path) => `keep:${path}`),
      ...masks.map((path) => `mask:${path}`),
      "--",
      command,
      ...args,
    ],
  };
}

/**
 * The variables of a sandboxed command: `env` with a home and a temporary directory in `work`, and
 * without the XDG directories, which name the hidden home.
 */
export function sandboxEnvironment(
  env: Readonly<Record<string, string>>,
  work: string,
): Record<string, string> {
  const kept = Object.entries(env).filter(([name]) => !name.startsWith("XDG_"));
  return { ...Object.fromEntries(kept), HOME: work, TMPDIR: work, [SANDBOXED]: "1" };
}

/** Deletes a sandbox's `work` directory. The overlay leaves a directory in it that nobody may enter. */
export function removeWork(work: string): void {
  const locked = join(work, ".sandbox/index/work");
  if (existsSync(locked)) chmodSync(locked, 0o700);
  rmSync(work, { recursive: true, force: true });
}

/** Whether this host can run the sandbox: it is opened once, around `true`. */
export function sandboxAvailable(options: SandboxOptions): { ok: true } | { ok: false; reason: string } {
  const { command, args } = sandboxCommand(options, "true", []);
  const probe = spawnSync(command, args, { encoding: "utf8" });
  if (probe.error !== undefined) {
    return { ok: false, reason: `${basename(command)} is not available (${probe.error.message})` };
  }
  if (probe.status !== 0) {
    const detail = probe.stderr.trim().split("\n").at(-1) ?? "";
    return {
      ok: false,
      reason: `this host does not allow unprivileged user, mount and PID namespaces${detail === "" ? "" : ` (${detail})`}`,
    };
  }
  return { ok: true };
}
