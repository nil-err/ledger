import { inflateSync } from "fflate";
import CRC32 from "crc-32";

export const maxInput = 32 * 1024 * 1024;
export class ImportError extends Error {}

function requireZip(ok: unknown): asserts ok {
  if (!ok) throw new ImportError("ZIP 结构、大小、校验或密码错误");
}

// Traditional PKZIP encryption. The header check alone is only one byte.
// Always verify the full plaintext length and CRC below, including for stored entries.
function unlock(data: Uint8Array, password: string | undefined, verifier: number) {
  if (!password) throw new ImportError("请提供压缩包密码");
  requireZip(data.length >= 12);
  let a = 0x12345678, b = 0x23456789, c = 0x34567890;
  const table = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
    return n;
  });
  function update(byte: number) {
    a = (a >>> 8) ^ table[(a ^ byte) & 255]!;
    b = Math.imul(b + (a & 255), 134775813) + 1;
    c = (c >>> 8) ^ table[(c ^ (b >>> 24)) & 255]!;
  }
  for (const byte of new TextEncoder().encode(password)) update(byte);
  const result = Uint8Array.from(data);
  for (let i = 0; i < result.length; i++) {
    const t = c | 2;
    const byte = result[i]! ^ ((Math.imul(t, t ^ 1) >>> 8) & 255);
    result[i] = byte;
    update(byte);
    if (i === 11) requireZip(byte === verifier);
  }
  return result.subarray(12);
}

// Strict ZIP32 subset. Never use entry names as filesystem paths. Read the
// directory before inflating, enforce actual output bounds even for forged sizes.
export function archive(input: Uint8Array, kind: "outer" | "xlsx", password?: string) {
  const outer = kind === "outer";
  let end = input.length - 22;
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  requireZip(end >= 0 && input.length <= maxInput);
  const earliest = Math.max(0, end - 65535);
  while (end >= earliest && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== input.length)) end--;
  requireZip(end >= earliest && !u32(end + 4));
  const count = u16(end + 10);
  requireZip(count === u16(end + 8) && count > 0 && count <= 1024);
  const directory = u32(end + 16);
  requireZip(directory + u32(end + 12) === end);
  let pos = directory, remaining = outer ? maxInput : 128 * 1024 * 1024;
  const files: Record<string, Uint8Array> = Object.create(null);
  const names = new Set<string>();
  const ranges: [number, number][] = [];
  for (let i = 0; i < count; i++) {
    requireZip(pos + 46 <= end && u32(pos) === 0x02014b50 && !u16(pos + 34));
    const flags = u16(pos + 8), method = u16(pos + 10), crc = u32(pos + 16);
    const packed = u32(pos + 20), size = u32(pos + 24), length = u16(pos + 28);
    const mode = u16(pos + 40) & 0xf000;
    const local = u32(pos + 42);
    const rawName = input.subarray(pos + 46, pos + 46 + length);
    const name = new TextDecoder(flags & 0x800 ? "utf-8" : "gb18030", { fatal: true, ignoreBOM: false }).decode(rawName);
    remaining -= size;
    requireZip(remaining >= 0 && !(flags & ~(outer ? 0x80f : 0x80e)) && (method === 0 || method === 8));
    requireZip(length > 0 && !names.has(name) && !/[\\:\p{Cc}\p{Cf}]/u.test(name) &&
      !name.startsWith("/") && !name.split("/").some(part => part === "." || part === ".."));
    names.add(name);
    const bill = outer && !name.startsWith("__MACOSX/") && /(^|\/)[^/]+\.(csv|xlsx)$/i.test(name);
    if (bill) requireZip(!(u16(pos + 38) & 16) && (!mode || mode === 0x8000) && size > 0 &&
      !Object.keys(files).length);
    requireZip(local + 30 <= directory && u32(local) === 0x04034b50 && u16(local + 6) === flags &&
      u16(local + 8) === method && u16(local + 26) === length && rawName.every((byte, j) => byte === input[local + 30 + j]));
    const start = local + 30 + length + u16(local + 28);
    let next = start + packed;
    requireZip(next <= directory);
    if (flags & 8) {
      const desc = next + (u32(next) === 0x08074b50 ? 4 : 0);
      next = desc + 12;
      requireZip(next <= directory && u32(desc) === crc && u32(desc + 4) === packed && u32(desc + 8) === size);
    } else {
      requireZip(u32(local + 14) === crc && u32(local + 18) === packed && u32(local + 22) === size);
    }
    ranges.push([local, next]);
    if (bill || (!outer && /^xl\/(sharedStrings|workbook|worksheets\/sheet\d+)\.xml$/.test(name))) {
      const bytes = input.subarray(start, start + packed);
      const data = flags & 1 ? unlock(bytes, password, flags & 8 ? u16(local + 10) >>> 8 : crc >>> 24) : bytes;
      const output = method === 0 ? data : inflateSync(data, { out: new Uint8Array(size + 1) });
      requireZip(output.length === size && (CRC32.buf(output) >>> 0) === crc);
      files[name] = output;
    }
    pos += 46 + length + u16(pos + 30) + u16(pos + 32);
  }
  let cursor = 0;
  for (const [start, next] of ranges.sort((a, b) => a[0] - b[0])) {
    requireZip(start === cursor);
    cursor = next;
  }
  requireZip(pos === end && cursor === directory);
  if (outer) requireZip(Object.keys(files).length === 1);
  return files;
}
