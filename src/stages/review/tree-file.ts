import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * Reads at most `limit` bytes of a file directly in the pull request tree, from the bot's own
 * process. The tree is untrusted: a pull request can turn the file into a symlink to
 * /proc/self/environ or /data/ai-keys.json (the bot's secrets), or into a FIFO or /dev/zero (a hang).
 * So only a regular file directly in the tree is read, never through a link, never more than the
 * limit. `null`: missing, or not such a file.
 */
export function readTreeFile(tree: string, name: string, limit: number): string | null {
  const file = path.join(tree, name);
  let fd: number | undefined;
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink()) return null;
    if (path.dirname(realpathSync(file)) !== realpathSync(tree)) return null;
    // O_NOFOLLOW: a link swapped in after the check is refused, not followed (where the OS has it).
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return null;
    const buffer = Buffer.alloc(Math.max(0, limit));
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Whether the tree has an entry of that name at all (a file, a link, anything). */
export function treeEntryExists(tree: string, name: string): boolean {
  try {
    lstatSync(path.join(tree, name));
    return true;
  } catch {
    return false;
  }
}
