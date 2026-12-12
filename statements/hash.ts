import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export function sha(input: string | Uint8Array) {
  return bytesToHex(sha256(typeof input === "string" ? new TextEncoder().encode(input) : input));
}
