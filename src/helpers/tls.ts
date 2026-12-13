import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { connect, type PeerCertificate } from "node:tls";

/**
 * The helper port speaks TLS with a self-signed certificate made at the first start (openssl, in
 * /data/helper-tls, the key 0600). Helpers do not trust it through a CA: they get its SHA-256
 * fingerprint with their pairing code (from the admin UI, over the owner's own channel) and pin it.
 * So nothing a helper sends (its token, later the code of a run) goes to anything else, on the
 * local network or the internet alike.
 */

export type HelperTls = { key: string; cert: string; fingerprint: string };

/** The key and certificate, made when missing. */
export function ensureHelperTls(dir: string, run: typeof execFileSync = execFileSync): HelperTls {
  const keyFile = path.join(dir, "key.pem");
  const certFile = path.join(dir, "cert.pem");
  if (!existsSync(keyFile) || !existsSync(certFile)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    // The key is never readable by others, not even between its making and the chmod below.
    const umask = process.umask(0o077);
    try {
      run("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", "3650", "-subj", "/CN=ReviewBot helpers"], { stdio: "ignore" });
    } finally {
      process.umask(umask);
    }
  }
  // The key is the bot's alone, whatever openssl and the umask made of it.
  chmodSync(dir, 0o700);
  chmodSync(keyFile, 0o600);
  const cert = readFileSync(certFile, "utf8");
  return { key: readFileSync(keyFile, "utf8"), cert, fingerprint: new X509Certificate(cert).fingerprint256 };
}

/** Fingerprints as openssl and Node print them (`AB:CD:…`), compared without case or separators. */
export const sameFingerprint = (a: string, b: string) => a.replace(/[^a-f0-9]/gi, "").toLowerCase() === b.replace(/[^a-f0-9]/gi, "").toLowerCase() && a.replace(/[^a-f0-9]/gi, "").length === 64;

const pem = (raw: Buffer) => `-----BEGIN CERTIFICATE-----\n${raw.toString("base64").replace(/(.{64})/g, "$1\n").replace(/\n$/, "")}\n-----END CERTIFICATE-----\n`;

/**
 * Fetches the certificate a server presents, without trusting it yet: the caller compares its
 * fingerprint before anything is sent. Returns its PEM and fingerprint.
 */
export function peerCertificate(host: string, port: number, timeoutMs = 10_000): Promise<{ pem: string; fingerprint: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, servername: isIpLiteral(host) ? undefined : host, rejectUnauthorized: false });
    const timer = setTimeout(() => socket.destroy(new Error(`no answer from ${host}:${port}`)), timeoutMs);
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      const cert = socket.getPeerCertificate() as PeerCertificate;
      socket.end();
      if (!cert?.raw) return reject(new Error(`${host}:${port} presented no certificate`));
      resolve({ pem: pem(cert.raw), fingerprint: cert.fingerprint256 });
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

const isIpLiteral = (host: string) => /^[\d.]+$/.test(host) || host.includes(":");

/**
 * TLS options that accept exactly the pinned certificate: it is the only CA, and the identity check
 * compares its fingerprint instead of the host name (the helper may reach ReviewBot by an address
 * the certificate does not name). Called during the handshake, before any data is sent.
 */
export function pinnedTls(certPem: string, fingerprint: string) {
  return {
    ca: [certPem],
    rejectUnauthorized: true,
    checkServerIdentity: (_host: string, cert: PeerCertificate) => (sameFingerprint(cert.fingerprint256, fingerprint) ? undefined : new Error("the ReviewBot's certificate is not the one this helper was paired with")),
  };
}
