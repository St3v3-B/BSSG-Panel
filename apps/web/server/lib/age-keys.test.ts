import { describe, expect, it } from "vitest";
import { agePublicKeyOf, bech32Decode, bech32Encode, fingerprintOf, generateAgeKeyPair, identityFile, isAgePublicKey, recipientOf } from "./age-keys";

// Hetzelfde paar als in daemon/internal/agecrypt/agecrypt_test.go (gemaakt met filippo.io/age); dat pakket opent ook
// vaste objecten van vóór de samenvoeging (testdata/), dus sleutels van hier passen op oude en nieuwe backups.
const VECTOR_SECRET = "AGE-SECRET-KEY-1NMWVW58GSKF58KZZX32KQ8YGWYLZFTDP4P3NLS3FFQZVW6Q7W2VQ0PPR95";
const VECTOR_PUBLIC = "age1sd4g2svmznq9g7qcujg3vplxgxtqltmpez30njdrdp2hfv03egzsz0xekm";

describe("age-sleutels", () => {
  it("leidt de publieke sleutel van filippo.io/age af", () => {
    expect(agePublicKeyOf(VECTOR_SECRET)).toBe(VECTOR_PUBLIC);
    expect(isAgePublicKey(VECTOR_PUBLIC)).toBe(true);
  });

  it("herstelsleutel van panelbackups: zelfde vector en vingerafdruk als de daemon (agecrypt.Fingerprint)", () => {
    const id = "AGE-SECRET-KEY-1VPP4Q9HQ6S0SWRPNZPCJEMNLA9LZHZ3XME53SDRZGG0L8PJ0D3DQLDQ3QZ";
    const pub = "age1hq5z2m37783sn7l8tphvqs4gjk3adf3hlyagqvd9l0l8v3rg84yqw62qtj";
    expect(agePublicKeyOf(id)).toBe(pub);
    expect(recipientOf(` ${id.toLowerCase()}\n`)).toBe(pub);
    expect(fingerprintOf(pub)).toBe("1008e98efa91151c");
    expect(recipientOf("AGE-SECRET-KEY-1NOPE")).toBeNull();
    expect(recipientOf(pub)).toBeNull();
  });

  it("nieuwe sleutelparen zijn geldig en passen bij elkaar", () => {
    const a = generateAgeKeyPair();
    const b = generateAgeKeyPair();
    expect(a.secretKey).toMatch(/^AGE-SECRET-KEY-1[02-9AC-HJ-NP-Z]{58}$/);
    expect(a.publicKey).toMatch(/^age1[02-9ac-hj-np-z]{58}$/);
    expect(agePublicKeyOf(a.secretKey)).toBe(a.publicKey);
    expect(a.secretKey).not.toBe(b.secretKey);
  });

  it("bech32: checksum en tekens worden gecontroleerd", () => {
    const enc = bech32Encode("age", Buffer.alloc(32, 7));
    expect(bech32Decode(enc).data).toEqual(Buffer.alloc(32, 7));
    const bad = enc.slice(0, -1) + (enc.endsWith("q") ? "p" : "q");
    expect(() => bech32Decode(bad)).toThrow();
    expect(() => agePublicKeyOf(VECTOR_PUBLIC)).toThrow();
    expect(isAgePublicKey("age1nope")).toBe(false);
    expect(isAgePublicKey(VECTOR_SECRET)).toBe(false);
  });

  it("identity-bestand zoals age-keygen", () => {
    const f = identityFile(VECTOR_SECRET, VECTOR_PUBLIC, new Date("2026-11-29T10:00:00.123Z"), "Panel backup recovery key");
    expect(f).toBe(`# Panel backup recovery key\n# created: 2026-11-29T10:00:00Z\n# public key: ${VECTOR_PUBLIC}\n${VECTOR_SECRET}\n`);
  });
});
