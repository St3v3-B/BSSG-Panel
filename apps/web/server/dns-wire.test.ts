// De kleine DNS-client tegen een nep-nameserver op 127.0.0.1 (UDP en TCP, eigen vrije poort; nooit poort 53).
import { createSocket, type Socket as Udp } from "node:dgram";
import { createServer, type AddressInfo, type Server } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeSoaResponse, encodeQuery, querySoa, serialBefore } from "./lib/dns-wire";

/** Antwoord met een SOA (gecomprimeerde namen) of REFUSED voor onbekende zones. */
function answer(q: Buffer): Buffer {
  const id = q.readUInt16BE(0);
  let off = 12;
  const labels: string[] = [];
  while (q[off]) {
    labels.push(q.subarray(off + 1, off + 1 + q[off]!).toString());
    off += 1 + q[off]!;
  }
  const qEnd = off + 5;
  const name = labels.join(".");
  const h = Buffer.alloc(12);
  h.writeUInt16BE(id, 0);
  if (name !== "catalog.invalid") {
    h.writeUInt16BE(0x8405, 2); // QR, AA, REFUSED
    h.writeUInt16BE(1, 4);
    return Buffer.concat([h, q.subarray(12, qEnd)]);
  }
  h.writeUInt16BE(0x8400, 2);
  h.writeUInt16BE(1, 4);
  h.writeUInt16BE(1, 6);
  const rdata = Buffer.concat([Buffer.from([0xc0, 12]), Buffer.from([0xc0, 12]), Buffer.from([0x78, 0x2a, 0x00, 0x07]), Buffer.alloc(16)]);
  const rr = Buffer.alloc(12);
  rr.writeUInt16BE(0xc00c, 0);
  rr.writeUInt16BE(6, 2);
  rr.writeUInt16BE(1, 4);
  rr.writeUInt32BE(0, 6);
  rr.writeUInt16BE(rdata.length, 10);
  return Buffer.concat([h, q.subarray(12, qEnd), rr, rdata]);
}

let udp: Udp, tcp: Server, port = 0;
beforeAll(async () => {
  tcp = createServer((s) => {
    s.on("data", (d: Buffer) => {
      const a = answer(d.subarray(2));
      const len = Buffer.alloc(2);
      len.writeUInt16BE(a.length);
      s.end(Buffer.concat([len, a]));
    });
  });
  await new Promise<void>((r) => tcp.listen(0, "127.0.0.1", () => r()));
  port = (tcp.address() as AddressInfo).port;
  udp = createSocket("udp4");
  udp.on("message", (m, rinfo) => udp.send(answer(m), rinfo.port, rinfo.address));
  await new Promise<void>((r, j) => {
    udp.once("error", j);
    udp.bind(port, "127.0.0.1", () => r());
  });
});
afterAll(() => {
  udp?.close();
  tcp?.close();
});

describe("dns-wire", () => {
  it("SOA over UDP en TCP: serial uit het antwoord, AA gezet", async () => {
    for (const viaTcp of [false, true]) {
      const r = await querySoa("127.0.0.1", "catalog.invalid.", { port, tcp: viaTcp });
      expect(r).toMatchObject({ rcode: 0, aa: true, serial: 0x782a0007 });
    }
  });
  it("REFUSED zonder serial; geen antwoord = timeout; geen IP = fout", async () => {
    expect(await querySoa("127.0.0.1", "example.test", { port })).toMatchObject({ rcode: 5, serial: null });
    const silent = createSocket("udp4");
    await new Promise<void>((r) => silent.bind(0, "127.0.0.1", () => r()));
    await expect(querySoa("127.0.0.1", "catalog.invalid", { port: (silent.address() as AddressInfo).port, timeoutMs: 200 })).rejects.toThrow(/timeout/);
    silent.close();
    await expect(querySoa("ns1.panel.test", "catalog.invalid")).rejects.toThrow(/not an IP/);
  });
  it("antwoord met een ander id wordt geweigerd; labels > 63 tekens ook", () => {
    const q = encodeQuery(7, "catalog.invalid");
    expect(() => decodeSoaResponse(answer(q), 8)).toThrow(/wrong id/);
    expect(() => encodeQuery(1, `${"a".repeat(64)}.test`)).toThrow();
  });
  it("serial-rekenkunde (RFC 1982), ook over de omslag", () => {
    expect(serialBefore(1, 2)).toBe(true);
    expect(serialBefore(2, 2)).toBe(false);
    expect(serialBefore(3, 2)).toBe(false);
    expect(serialBefore(4294967295, 1)).toBe(true);
  });
});
