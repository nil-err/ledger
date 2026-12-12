// ECMA-376 password-protected OOXML. Only the encrypted package enters storage.
import * as CFB from "cfb";
import { SaxesParser } from "saxes";
import { cbc, ecb } from "@noble/ciphers/aes.js";
import { sha1 } from "@noble/hashes/legacy.js";
import { sha256, sha384, sha512 } from "@noble/hashes/sha2.js";
import { concatBytes, hexToBytes } from "@noble/hashes/utils.js";
import { ImportError, maxInput } from "./archive.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw new ImportError("工作簿加密格式或密码错误");
}
function int(n: number) {
  const value = new Uint8Array(4);
  new DataView(value.buffer).setUint32(0, n, true);
  return value;
}
const hashers = new Map([["SHA1", sha1], ["SHA256", sha256], ["SHA384", sha384], ["SHA512", sha512]]);
type Hash = (bytes: Uint8Array) => Uint8Array;
function derive(password: string, salt: Uint8Array, hash: Hash, iterations: number) {
  check(Number.isInteger(iterations) && iterations > 0 && iterations <= 1000000 && password.length <= 1024);
  const utf16 = new Uint8Array(password.length * 2);
  const view = new DataView(utf16.buffer);
  for (let i = 0; i < password.length; i++) view.setUint16(i * 2, password.charCodeAt(i), true);
  let result = hash(concatBytes(salt, utf16));
  utf16.fill(0);
  for (let i = 0; i < iterations; i++) result = hash(concatBytes(int(i), result));
  return result;
}

const raw = { disablePadding: true };
function standard(info: Uint8Array, data: Uint8Array, password: string) {
  const header = new DataView(info.buffer, info.byteOffset, info.length);
  const offset = 12 + header.getUint32(8, true);
  check(header.getUint32(20, true) === 0x660e && header.getUint32(28, true) === 128 &&
    header.getUint32(offset, true) === 16);
  const salt = info.subarray(offset + 4, offset + 20);
  const final = sha1(concatBytes(derive(password, salt, sha1, 50000), int(0)));
  const pad = new Uint8Array(64).fill(0x36);
  final.forEach((byte, i) => { pad[i] = byte ^ 0x36; });
  const key = sha1(pad).slice(0, 16);
  const verifier = ecb(key, raw).decrypt(info.slice(offset + 20, offset + 36));
  const expected = ecb(key, raw).decrypt(info.slice(offset + 40, offset + 72));
  check(sha1(verifier).every((b,i) => b === expected[i]));
  return ecb(key, raw).decrypt(data);
}

function agile(info: Uint8Array, data: Uint8Array, password: string) {
  const parser = new SaxesParser();
  let key: Record<string,string> = {}, pkg: Record<string,string> = {};
  parser.on("opentag", ({ name, attributes }) => {
    if (name.endsWith(":encryptedKey")) key = attributes;
    if (name === "keyData") pkg = attributes;
  });
  parser.write(new TextDecoder().decode(info.subarray(8))).close();
  for (const part of [key, pkg]) check(part.cipherAlgorithm === "AES" && part.cipherChaining === "ChainingModeCBC"
    && part.blockSize === "16" && ["128","192","256"].includes(part.keyBits!));
  const hash = hashers.get(key.hashAlgorithm!), packageHash = hashers.get(pkg.hashAlgorithm!);
  check(hash && packageHash);
  const decode = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const salt = decode(key.saltValue!), packageSalt = decode(pkg.saltValue!);
  const base = derive(password, salt, hash, Number(key.spinCount));
  function unlock(block: string, value: string) {
    const derived = hash!(concatBytes(base, hexToBytes(block)));
    const aesKey = new Uint8Array(Number(key.keyBits) / 8).fill(0x36);
    aesKey.set(derived.subarray(0, aesKey.length));
    return cbc(aesKey, salt, raw).decrypt(decode(value));
  }
  const verifier = unlock("fea7d2763b4b9e79", key.encryptedVerifierHashInput!);
  const expected = unlock("d7aa0f6d3061344e", key.encryptedVerifierHashValue!);
  check(hash(verifier).every((b,i) => expected[i] === b));
  const packageKey = unlock("146e0be7abacd0d6", key.encryptedKeyValue!).slice(0, Number(pkg.keyBits) / 8);
  const result = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 4096) {
    const iv = packageHash(concatBytes(packageSalt, int(i / 4096))).slice(0, 16);
    result.set(cbc(packageKey, iv, raw).decrypt(data.subarray(i, i + 4096)), i);
  }
  return result;
}

export function decryptWorkbook(input: Uint8Array, password: string) {
  const file = CFB.parse(Uint8Array.from(input));
  function stream(name: string) {
    const entry = CFB.find(file, name);
    check(entry && entry.size > 8 && entry.size <= maxInput);
    return Uint8Array.from(entry.content);
  }
  const info = stream("EncryptionInfo"), pkg = stream("EncryptedPackage");
  const size = new DataView(pkg.buffer).getBigUint64(0, true);
  check(info.length < 1024 * 1024 && (info[2] === 2 || info[2] === 4) &&
    size > 0 && Math.ceil(Number(size) / 16) * 16 === pkg.length - 8);
  return (info[2] === 2 ? standard : agile)(info, pkg.subarray(8), password).subarray(0, Number(size));
}
