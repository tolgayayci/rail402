import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/** The largest secret file read; a key or a database URL is far smaller. */
const MAX_BYTES = 4_096;

/**
 * The trimmed content of the secret file at `path`: a regular file of at most 4 KiB that others cannot
 * read and that neither its group nor others can write. Throws an Error saying what is wrong with it,
 * never what it holds.
 */
export function readSecretFile(path: string): string {
  let descriptor: number;
  try {
    descriptor = openSync(path, "r");
  } catch {
    throw new Error("cannot be read");
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new Error("is not a regular file");
    if (stat.size > MAX_BYTES) throw new Error(`is larger than ${String(MAX_BYTES)} bytes`);
    if ((stat.mode & 0o022) !== 0) throw new Error("is writable by its group or by others (chmod 0440)");
    if ((stat.mode & 0o004) !== 0) throw new Error("is readable by others (chmod 0440)");
    const buffer = Buffer.alloc(MAX_BYTES);
    return buffer
      .subarray(0, readSync(descriptor, buffer, 0, MAX_BYTES, 0))
      .toString("utf8")
      .trim();
  } finally {
    closeSync(descriptor);
  }
}
