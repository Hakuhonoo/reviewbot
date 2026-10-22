import { readFileSync } from "node:fs";
import os from "node:os";

/**
 * Which user owns the other end of a loopback TCP connection, from the kernel's socket tables
 * (`/proc/net/tcp` and `/proc/net/tcp6` of the container's network namespace). Pull request code
 * shares that namespace, so a loopback address alone does not tell it apart from the bot; the
 * owner of the client socket does, and no other user can make a socket that the kernel lists as
 * the bot's.
 */

export type Endpoint = { address: string; port: number };

/** The client's socket: local end `client`, remote end `server`. */
export type Connection = { client: Endpoint; server: Endpoint };

const ESTABLISHED = "01";

/** "127.0.0.1", "::ffff:127.0.0.1" and "0:0:0:0:0:0:0:1" become "127.0.0.1", "127.0.0.1" and "::1". */
export function canonicalAddress(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return mapped[1];
  if (!address.includes(":")) return address;
  let canonical: string;
  try {
    canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  } catch {
    return address;
  }
  // The URL form of an IPv4-mapped address is "::ffff:7f00:1".
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!hexMapped) return canonical;
  const [hi, lo] = [parseInt(hexMapped[1], 16), parseInt(hexMapped[2], 16)];
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

/** An address as the kernel prints it: 32-bit words in host byte order, in hex. */
function procAddress(hex: string): string {
  const words = hex.match(/.{8}/g) ?? [];
  const bytes = Buffer.alloc(words.length * 4);
  words.forEach((w, i) => {
    const n = parseInt(w, 16) >>> 0;
    if (os.endianness() === "LE") bytes.writeUInt32LE(n, i * 4);
    else bytes.writeUInt32BE(n, i * 4);
  });
  if (bytes.length === 4) return [...bytes].join(".");
  const groups = Array.from({ length: 8 }, (_, i) => bytes.readUInt16BE(i * 2).toString(16));
  return canonicalAddress(groups.join(":"));
}

function procEndpoint(field: string): Endpoint | null {
  const [hex, port] = field.split(":");
  if (!hex || !port || (hex.length !== 8 && hex.length !== 32)) return null;
  return { address: procAddress(hex), port: parseInt(port, 16) };
}

const same = (a: Endpoint, b: Endpoint) => a.port === b.port && canonicalAddress(a.address) === canonicalAddress(b.address);

/**
 * The uid that owns the client socket of `conn`, or null when the tables have no established
 * socket for it. Only ESTABLISHED sockets count: a socket its process has closed can be listed with
 * uid 0 while it times out, so a client that sends a request and closes at once is not taken for root.
 */
export function socketOwner(tables: readonly string[], conn: Connection): number | null {
  for (const table of tables) {
    for (const line of table.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 8 || cols[3] !== ESTABLISHED) continue;
      const local = procEndpoint(cols[1]);
      const remote = procEndpoint(cols[2]);
      if (!local || !remote || !same(local, conn.client) || !same(remote, conn.server)) continue;
      const uid = Number(cols[7]);
      return Number.isInteger(uid) ? uid : null;
    }
  }
  return null;
}

/** The kernel's TCP tables; missing ones are left out. */
export function readSocketTables(): string[] {
  const tables: string[] = [];
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    try {
      tables.push(readFileSync(file, "utf8"));
    } catch {
      // No IPv6, or not Linux.
    }
  }
  return tables;
}
