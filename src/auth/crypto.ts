import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
}

export function decodeBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const buf = Buffer.from(text, "base64url");
  const copy = new Uint8Array(new ArrayBuffer(buf.byteLength));
  copy.set(buf);
  return copy;
}

export function randomToken(): string {
  return base64Url(randomBytes(32));
}

export function hashTokenSync(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("base64url");
}

export async function hashToken(text: string): Promise<string> {
  return hashTokenSync(text);
}

export function secretsMatchSync(a: string, b: string): boolean {
  const left = createHash("sha256").update(a, "utf8").digest();
  const right = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(left, right);
}

export async function secretsMatch(a: string, b: string): Promise<boolean> {
  return secretsMatchSync(a, b);
}

export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
