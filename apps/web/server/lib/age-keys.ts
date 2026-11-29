/**
 * age-sleutels (X25519) in het formaat van https://age-encryption.org/v1: `age1…` (publiek) en `AGE-SECRET-KEY-1…`
 * (privé), beide bech32. Alleen sleutelbeheer; versleutelen en ontsleutelen doet de daemon (filippo.io/age).
 * Een sleutel van hier werkt met `age -d -i sleutel.txt` en met `panel-daemon backup-tool decrypt`.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i]!;
  }
  return chk >>> 0;
}

const hrpExpand = (hrp: string) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];

function convertBits(data: Uint8Array | number[], from: number, to: number, pad: boolean): number[] {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const max = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & max);
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & max);
  } else if (bits >= from || ((acc << (to - bits)) & max) !== 0) {
    throw new Error("invalid padding");
  }
  return out;
}

/** bech32 (BIP 173, zonder lengtegrens zoals age). */
export function bech32Encode(hrp: string, data: Uint8Array): string {
  const h = hrp.toLowerCase();
  const words = convertBits(data, 8, 5, true);
  const mod = polymod([...hrpExpand(h), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return `${h}1${[...words, ...checksum].map((w) => CHARSET[w]).join("")}`;
}

export function bech32Decode(s: string): { hrp: string; data: Buffer } {
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) throw new Error("mixed case");
  const lower = s.toLowerCase();
  const pos = lower.lastIndexOf("1");
  if (pos < 1 || pos + 7 > lower.length) throw new Error("invalid bech32");
  const hrp = lower.slice(0, pos);
  const words = [...lower.slice(pos + 1)].map((c) => {
    const i = CHARSET.indexOf(c);
    if (i < 0) throw new Error("invalid character");
    return i;
  });
  if (polymod([...hrpExpand(hrp), ...words]) !== 1) throw new Error("invalid checksum");
  return { hrp, data: Buffer.from(convertBits(words.slice(0, -6), 5, 8, false)) };
}

const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");

/** Publieke sleutel (`age1…`) bij een privésleutel (`AGE-SECRET-KEY-1…`). Gooit bij een ongeldige sleutel. */
export function agePublicKeyOf(secretKey: string): string {
  const { hrp, data } = bech32Decode(secretKey.trim());
  if (hrp !== "age-secret-key-" || data.length !== 32) throw new Error("not an age X25519 secret key");
  const priv = createPrivateKey({ key: Buffer.concat([PKCS8_X25519, data]), format: "der", type: "pkcs8" });
  const x = createPublicKey(priv).export({ format: "jwk" }).x!;
  return bech32Encode("age", Buffer.from(x, "base64url"));
}

/** Nieuw sleutelpaar. */
export function generateAgeKeyPair(): { secretKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const d = Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url");
  const x = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  return { secretKey: bech32Encode("age-secret-key-", d).toUpperCase(), publicKey: bech32Encode("age", x) };
}

/** Is s een geldige publieke age-sleutel? */
export function isAgePublicKey(s: string): boolean {
  try {
    const { hrp, data } = bech32Decode(s);
    return hrp === "age" && data.length === 32 && s === s.toLowerCase();
  } catch {
    return false;
  }
}

/** Identity-bestand zoals age-keygen het schrijft (regels met # zijn commentaar). */
export function identityFile(secretKey: string, publicKey: string, createdAt: Date, title: string): string {
  return `# ${title}\n# created: ${createdAt.toISOString().replace(/\.\d{3}Z$/, "Z")}\n# public key: ${publicKey}\n${secretKey}\n`;
}
