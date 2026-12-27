import { createHash, randomBytes, scryptSync, timingSafeEqual, createCipheriv, createDecipheriv } from "node:crypto";

/** Phase 4: pinned scrypt params, recorded in the stored format.
 *  New:  scrypt:N=32768,r=8,p=1:<saltHex>:<hashHex>
 *  Legacy Phase 2 format `scrypt:<saltHex>:<hashHex>` (Node defaults
 *  N=16384,r=8,p=1) still verifies and is upgraded on login. */
export const SCRYPT_PARAMS = { N: 32768, r: 8, p: 1, keyLen: 64 } as const;
const LEGACY_PARAMS = { N: 16384, r: 8, p: 1, keyLen: 64 } as const;

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const { N, r, p: par, keyLen } = SCRYPT_PARAMS;
  const hash = scryptSync(password, salt, keyLen, { N, r, p: par, maxmem: 128 * 1024 * 1024 }).toString("hex");
  return `scrypt:N=${N},r=${r},p=${par}:${salt}:${hash}`;
}
function parseStored(stored: string) {
  const parts = stored.split(":");
  if (parts[0] !== "scrypt") return null;
  if (parts.length === 4) {
    const m = /^N=(\d+),r=(\d+),p=(\d+)$/.exec(parts[1]);
    if (!m) return null;
    return { N: +m[1], r: +m[2], p: +m[3], keyLen: 64, salt: parts[2], hash: parts[3] };
  }
  if (parts.length === 3) return { ...LEGACY_PARAMS, salt: parts[1], hash: parts[2] };
  return null;
}
export function verifyPassword(password: string, stored: string): boolean {
  const parsed = parseStored(stored);
  if (!parsed || !parsed.salt || !parsed.hash) return false;
  try {
    const candidate = scryptSync(password, parsed.salt, parsed.keyLen,
      { N: parsed.N, r: parsed.r, p: parsed.p, maxmem: 128 * 1024 * 1024 });
    const expected = Buffer.from(parsed.hash, "hex");
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
  } catch { return false; }
}
/** True when the stored hash uses weaker/legacy params and should be rehashed. */
export function passwordNeedsRehash(stored: string): boolean {
  const parsed = parseStored(stored);
  if (!parsed) return true;
  return parsed.N < SCRYPT_PARAMS.N || parsed.r < SCRYPT_PARAMS.r || parsed.p < SCRYPT_PARAMS.p;
}
let dummyHash: string | null = null;
/** Timing-equalized verify for unknown accounts (enumeration resistance). */
export function verifyDummyPassword(password: string): void {
  dummyHash ??= hashPassword("dummy-password-for-timing-equalization");
  verifyPassword(password, dummyHash);
}
export function timingSafeStringEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function newSessionToken(): string {
  return randomBytes(32).toString("base64url");
}
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** AES-256-GCM encryption for provider API keys at rest. */
function key(): Buffer | null {
  const hex = process.env.ENCRYPTION_KEY ?? "";
  return /^[0-9a-fA-F]{64}$/.test(hex) ? Buffer.from(hex, "hex") : null;
}
export function encryptSecret(plain: string): string {
  const k = key();
  if (!k) throw new Error("ENCRYPTION_KEY (64 hex chars) is required to store provider keys");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", k, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), enc.toString("base64")].join(":");
}
export function decryptSecret(stored: string): string | null {
  const k = key();
  if (!k) return null;
  try {
    const [, iv, tag, enc] = stored.split(":");
    const decipher = createDecipheriv("aes-256-gcm", k, Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(enc, "base64")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
export const maskKey = (k: string | null | undefined) => (k ? `••••${k.slice(-4)}` : null);
