import { createHash } from "node:crypto";
import { ImportError } from "./formats.ts";
import type { prepare } from "./statement.ts";

type Statement = Awaited<ReturnType<typeof prepare>>;
type Metadata = {
  space_id: string; version: number;
  chunk_count: number; ignored_count: number; needs_review_count: number; conflict_count: number;
  id: string; status: string; row_count: number; processed_count: number;
  filename: string; source_file_sha256: string; source_platform: string; source_layer: string };

export function chunks(rows: unknown[]) {
  const result: string[] = [];
  let group: string[] = [], size = 0;
  function flush() {
    if (group.length) result.push(`{"chunk_index":${result.length},"rows":[${group.join(",")}]}`);
    group = [];
    size = 0;
  }
  for (const row of rows) {
    const json = JSON.stringify(row);
    const length = Buffer.byteLength(json) + 1;
    const limit = 512 * 1024 - 64; // reserve envelope and commas
    if (length > limit) throw new ImportError("单行超出分片限制");
    if (size + length > limit || group.length === 50) flush();
    group.push(json);
    size += length;
  }
  flush();
  return result;
}

function identifier(id: string) {
  if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id)) throw new ImportError("无效批次或空间标识");
  return id;
}

export function target(origin: string, space: string) {
  const url = URL.parse(origin);
  if (url?.protocol !== "https:" || url.origin !== origin) throw new ImportError("请指定 HTTPS 站点与空间");
  return { origin, space: identifier(space) };
}

export function digest(...parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// Node runs the CLI directly, outside the Worker build. Match computeRequestHash
// on the actual JSON wire values (including omitted optional fields).
export function requestHash(value: unknown) {
  function canonical(item: unknown): string {
    if (item === null || typeof item !== "object") return JSON.stringify(item);
    if (Array.isArray(item)) return "[" + item.map(canonical).join(",") + "]";
    const record = item as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map(k => JSON.stringify(k) + ":" + canonical(record[k])).join(",") + "}";
  }
  return createHash("sha256").update(canonical(value)).digest("base64url");
}

function draft(statement: Statement, origin: string, space: string, resume?: string) {
  const destination = target(origin, space);
  if (!statement.source || statement.rows.some(row => row.source_account_id !== statement.source))
    throw new ImportError("请在映射中明确来源账户 source_account_id");
  const bodies = chunks(statement.rows);
  const chunk_hashes = bodies.map(body => requestHash(JSON.parse(body).rows));
  const binding = digest("ledger-draft-v1", destination, statement.hash, statement.mappingHash, chunk_hashes, statement.review);
  const metadata = {
    space_id: space, source_platform: statement.platform as string, source_layer: "payer_channel",
    source_file_sha256: statement.hash, chunk_hashes,
    filename: statement.platform + "-" + bodies.length + "-" + binding + (statement.platform === "wechat" ? ".xlsx" : ".csv"),
  };
  const request_hash = requestHash(metadata);
  const key = digest("imports:draft", request_hash);
  const confirmation = digest("upload", key, resume === undefined ? null : identifier(resume));
  return { bodies, key, metadata, confirmation, request_hash };
}

export function localPreview(statement: Statement, origin?: string, space?: string, resume?: string) {
  const destination = origin === undefined && space === undefined && resume === undefined
    ? undefined : target(origin ?? "", space ?? "");
  const held = statement.review.filter(r => r.held).length;
  const plan = destination && !held && statement.source ? draft(statement, destination.origin, destination.space, resume) : undefined;
  const counts = Object.fromEntries(Object.entries(Object.groupBy(statement.rows, row => row.direction))
    .map(([key, rows]) => [key, rows!.length]));
  return { platform: statement.platform, period: statement.period, destination, resume,
    total: statement.rows.length + held, held, counts, channel_mapped: !!statement.channel, source_account_mapped: !!statement.source,
    split: statement.rows.filter(row => row.payment_legs && row.payment_legs.length > 1).length,
    promo_unsplit: statement.rows.filter(row => row.promo_unsplit).length,
    family_card: statement.rows.filter(row => row.settlement_role === "family_card").length,
    review: statement.review,
    chunk_count: plan?.bodies.length, request_hash: plan?.request_hash, upload_confirmation: plan?.confirmation };
}

export function actionConfirmation(action: "commit" | "rollback", origin: string, space: string, batch: Metadata) {
  return digest(action, target(origin, space), batch.id, batch.version, batch.status, batch.filename,
    batch.source_file_sha256, batch.chunk_count, batch.row_count);
}

export function uploadFailure(error: unknown): never {
  const reason = error instanceof ImportError ? error.message : "无法确认上传结果";
  throw new ImportError(reason + "。请在目标空间的「导入审核」核验原批次，勿重复建批。");
}

export function client(origin: string, space: string, pat: string, send = fetch) {
  target(origin, space);
  if (!pat) throw new ImportError("请提供 LEDGER_PAT");
  const base = origin + "/api/imports/batches";
  async function request<T = Metadata>(path: string, body?: string, key?: string) {
    const response = await send(base + path + "?space_id=" + encodeURIComponent(space), {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(60000),
      headers: { Authorization: "Bearer " + pat, "Content-Type": "application/json",
        ...(key ? { "Idempotency-Key": key } : {}) },
      ...(body ? { body } : {}),
    });
    if (!response.ok) throw new ImportError("M2 请求失败 HTTP " + response.status);
    return response.json() as Promise<T>;
  }
  async function preview(id: string) {
    const batch = await request("/" + identifier(id));
    if (batch.id !== id || batch.space_id !== space) throw new ImportError("原批次或空间不匹配");
    return batch;
  }
  async function upload(statement: Statement, resume: string | undefined, onBatch: (id: string) => void, confirm: string | undefined) {
    if (!statement.rows.length || statement.review.some(entry => entry.held))
      throw new ImportError("存在未确定的交易方向或流转账户，请先核对本地预览");
    const { bodies, key, metadata, confirmation } = draft(statement, origin, space, resume);
    if (confirm !== confirmation) throw new ImportError("上传确认不匹配，请重新预览并核对目标与内容");
    return uploadDraft({ bodies, key, metadata }, resume, onBatch);
  }
  async function uploadDraft({ bodies, key, metadata }: Pick<ReturnType<typeof draft>, "bodies" | "key" | "metadata">,
    resume: string | undefined, onBatch: (id: string) => void) {
    if (metadata.space_id !== space) throw new ImportError("空间不匹配");
    // imports:draft has no GET permission. Replay create with the same key to recover the batch.
    const batch = await request("", JSON.stringify(metadata), key);
    if (batch.space_id !== space) throw new ImportError("空间不匹配");
    if ((resume !== undefined && batch.id !== resume) || batch.source_platform !== metadata.source_platform ||
      batch.source_layer !== metadata.source_layer || batch.source_file_sha256 !== metadata.source_file_sha256 ||
      batch.filename !== metadata.filename) throw new ImportError("原批次、文件或映射不匹配");
    const id = identifier(batch.id);
    if (batch.status === "committed") {
      if (batch.chunk_count !== bodies.length || !Number.isSafeInteger(batch.row_count) ||
        batch.row_count < 0 || batch.processed_count !== batch.row_count ||
        batch.row_count > bodies.reduce((sum, body) => sum + JSON.parse(body).rows.length, 0))
        throw new ImportError("无法确认原批次提交结果");
      return { id, status: "committed", message: "原批次已提交，无需重复上传或提交。",
        chunk_count: batch.chunk_count, row_count: batch.row_count };
    }
    if (batch.status === "rolled_back") throw new ImportError("原批次已撤销");
    if (batch.status !== "draft") throw new ImportError("无法确认原批次是否已提交");
    onBatch(id);
    // Replay from zero. Acknowledgements can be lost and row_count excludes duplicates.
    let accepted = 0;
    for (const [index, body] of bodies.entries()) {
      const ack = await request<{ batch_id: string; chunk_index: number; accepted_count: number }>(
        "/" + batch.id + "/chunks", body);
      if (ack.batch_id !== batch.id || ack.chunk_index !== index || !Number.isSafeInteger(ack.accepted_count) ||
        ack.accepted_count < 0 || ack.accepted_count > 50) throw new ImportError("分片回执不匹配");
      accepted += ack.accepted_count;
    }
    return { id: batch.id, status: "draft", chunk_count: bodies.length, row_count: accepted };
  }
  async function finish(action: "commit" | "rollback", id: string, confirm: string | undefined) {
    if (!confirm) throw new ImportError("请先查询 status 并确认操作");
    const batch = await preview(id);
    if (actionConfirmation(action, origin, space, batch) !== confirm)
      throw new ImportError("批次或操作已变化，请重新查询 status 并确认");
    if (action === "commit") {
      const expected = /^(?:wechat|alipay)-(\d+)-[a-f0-9]{64}\.(?:xlsx|csv)$/.exec(batch.filename);
      if (!expected || batch.chunk_count !== Number(expected[1])) throw new ImportError("无法确认分片完整，请先续传原批次");
    }
    const end = action === "commit" ? "committed" : "rolled_back";
    const active = action === "commit" ? "committing" : "rolling_back";
    for (let i = 0; i < 10000; i++) {
      const batch = await request("/" + identifier(id) + "/" + action, '{"batch_size":50}');
      if (batch.status === end) return batch;
      if (batch.status !== active) break;
    }
    throw new ImportError("批次尚未完成，请核对状态后续提");
  }
  return { upload, uploadDraft, preview, finish };
}

export function summary(batch: Metadata) {
  const { id, status, row_count, processed_count } = batch;
  const { ignored_count, conflict_count, needs_review_count, chunk_count } = batch;
  return { id, status, row_count, processed_count, chunk_count, ignored_count, conflict_count, needs_review_count };
}
