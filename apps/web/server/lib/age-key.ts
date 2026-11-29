/**
 * Herstelsleutels voor panelbackups (docs/disaster-recovery.md): een age-X25519-sleutelpaar.
 *
 * - herstelsleutel (identity): `AGE-SECRET-KEY-1…` — de admin ziet hem één keer; het panel bewaart hem niet;
 * - publieke sleutel (recipient): `age1…` — in settings, daarmee versleutelt de daemon elke panelbackup;
 * - vingerafdruk: eerste 16 hex-tekens van SHA-256 over de recipient (zelfde als paneldr.Fingerprint in de daemon).
 *
 * Bech32 volgens BIP-173 (zoals age): 32 bytes in groepen van 5 bits plus een checksum van 6 tekens.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 25;
    chk = (((chk & 0x1ffffff) << 5) ^ v) >>> 0;
    for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk = (chk ^ GEN[i]!) >>> 0;
  }
  return chk;
}

const hrpExpand = (hrp: string) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];

function toWords(bytes: Uint8Array): number[] {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out.push((acc >> bits) & 31);
    }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}

function fromWords(words: number[]): Uint8Array | null {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const w of words) {
    acc = ((acc << 5) | w) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 255);
    }
  }
  if (bits >= 5 || (acc << (8 - bits)) & 255) return null;
  return Uint8Array.from(out);
}

export function bech32Encode(hrp: string, data: Uint8Array): string {
  const words = toWords(data);
  const pm = polymod([...hrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const check = Array.from({ length: 6 }, (_, i) => (pm >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...check].map((w) => CHARSET[w]).join("")}`;
}

export function bech32Decode(s: string): { hrp: string; data: Uint8Array } | null {
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) return null;
  const str = s.toLowerCase();
  const pos = str.lastIndexOf("1");
  if (pos < 1 || pos + 7 > str.length) return null;
  const hrp = str.slice(0, pos);
  const words: number[] = [];
  for (const c of str.slice(pos + 1)) {
    const v = CHARSET.indexOf(c);
    if (v < 0) return null;
    words.push(v);
  }
  if (polymod([...hrpExpand(hrp), ...words]) !== 1) return null;
  const data = fromWords(words.slice(0, -6));
  return data ? { hrp, data } : null;
}

export interface RecoveryKeyPair {
  /** De herstelsleutel (geheim, één keer tonen). */
  identity: string;
  /** Publieke sleutel voor de daemon. */
  recipient: string;
  fingerprint: string;
}

export const fingerprintOf = (recipient: string) => createHash("sha256").update(recipient.trim()).digest("hex").slice(0, 16);

/** Een geldige age-recipient (age1… met 32 bytes). */
export function isRecipient(s: string): boolean {
  const d = bech32Decode(s.trim());
  return !!d && d.hrp === "age" && d.data.length === 32;
}

export function generateRecoveryKey(): RecoveryKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const d = Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url");
  const x = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  const recipient = bech32Encode("age", x);
  return { identity: bech32Encode("age-secret-key-", d).toUpperCase(), recipient, fingerprint: fingerprintOf(recipient) };
}

/** Publieke sleutel van een herstelsleutel (voor tests en om een ingevoerde sleutel te controleren); null = ongeldig. */
export function recipientOf(identity: string): string | null {
  const d = bech32Decode(identity.trim());
  if (!d || d.hrp !== "age-secret-key-" || d.data.length !== 32) return null;
  const priv = createPrivateKey({ key: { kty: "OKP", crv: "X25519", d: Buffer.from(d.data).toString("base64url"), x: "" }, format: "jwk" });
  const x = Buffer.from(createPublicKey(priv).export({ format: "jwk" }).x!, "base64url");
  return bech32Encode("age", x);
}
