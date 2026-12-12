import { AuthError } from "../auth/identity";
import type { LedgerEnv } from "../env";
import type { ObjectStoragePort } from "../platform/object-storage";

export function importOriginalKey(spaceId: string, batchId: string, digest: string) {
  return `spaces/${spaceId}/imports/${batchId}/${digest}`;
}

// A private R2 binding on Workers. Self-hosted storage handles signed PUTs in
// process so an original never has to leave the host or share attachment GC.
export function originalStorage(env: LedgerEnv, objects?: ObjectStoragePort): LedgerEnv["IMPORT_ORIGINALS"] {
  if (!objects?.fetch) return env.IMPORT_ORIGINALS;
  async function read(key: string) {
    const meta = await objects!.headObject(key);
    if (!meta) return null;
    if (meta.sizeBytes < 1 || meta.sizeBytes > 32 * 1024 * 1024) throw new AuthError(409, "import_digest_mismatch");
    const bytes = await objects!.getObjectRange(key, 0, meta.sizeBytes - 1);
    if (!bytes || bytes.byteLength !== meta.sizeBytes) throw new AuthError(409, "import_digest_mismatch");
    return bytes;
  }
  return {
    async put(key, value) {
      const grant = await objects.presignPut({ key, contentLength: value.byteLength,
        contentType: "application/octet-stream", expiresInSeconds: 60, ifNoneMatch: "*" });
      const response = await objects.fetch!(new Request(grant.url, {
        method: "PUT", headers: grant.headers, body: value, redirect: "manual",
      }));
      if (response.status === 412) {
        const previous = await read(key);
        const input = new Uint8Array(value);
        if (!previous || previous.length !== input.length || !previous.every((b,i) => b === input[i]))
          throw new AuthError(409, "import_digest_mismatch");
      } else if (!response.ok) throw new AuthError(503, "import_storage_unavailable");
    },
    async get(key) {
      const bytes = await read(key);
      return bytes ? { arrayBuffer: async () => Uint8Array.from(bytes).buffer } : null;
    },
  };
}
