import { sha } from "../hash.ts";
import { decodeCsvText, ImportError } from "../formats.ts";
import { parse } from "csv-parse/browser/esm/sync";
import { chunks, digest, requestHash, client, target, uploadFailure } from "../batches.ts";

type Event = "expense" | "income" | "refund" | "credit_repayment";
type Account = {
  source_account_id: string;
  funding_account_id: string;
  kind: "deposit" | "credit_card";
  debit: "out" | "in";
  opening_cents?: number;
  closing_cents?: number;
};
type Columns = {
  date: string; account: string; debit: string; credit: string; event: string; reference: string;
  balance?: string; shared?: string; original?: string; peer?: string; currency?: string; base_amount?: string;
};
// One entry per known financial target, with a shared identifier (when available).
type Evidence = {
  space_id: string; target: string; funding_account_id: string; currency: string;
  event: Event; date: string; amount_cents: number; shared?: string;
  locked?: boolean; split?: boolean; peer_account_id?: string;
};
export type Mapping = {
  space_id: string; source_platform: string; month: string; currency: string;
  base_currency?: string;
  columns: Columns; accounts: Record<string, Account>; events: Record<string, Event>;
  evidence?: Evidence[];
  fx_rate_num?: number; fx_rate_den?: number;
};

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("银行账单结构、映射或金额无效");
}
function safe(value: number) {
  check(Number.isSafeInteger(value));
  return value;
}
function cents(value: string) {
  const match = /^(-?(?:\d+|\d{1,3}(?:,\d{3})+))(?:\.(\d{1,2}))?$/.exec(value);
  if (!match) return undefined;
  const amount = Number(match[1]!.replaceAll(",", "") + (match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(amount) ? amount : undefined;
}
function validDate(day: string) {
  return /^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0, 10) === day;
}
function id(value: string) {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256;
}
function lookup<T>(table: Record<string, T>, key: string) {
  return key && Object.hasOwn(table, key) ? table[key] : undefined;
}
function index<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(row);
  }
  return groups;
}
const events = ["expense", "income", "refund", "credit_repayment"];

export function bankTable(bytes: Uint8Array) {
  check(bytes.length <= 32 * 1024 * 1024 && !bytes.includes(0));
  const [header, ...records]: string[][] = parse(decodeCsvText(bytes), {
    record_delimiter: ["\r\n", "\n", "\r"], max_record_size: 512 * 1024, to: 50002,
    cast(value, context) { check(context.index < 128); return value; },
  });
  check(header && header.every(id) && new Set(header).size === header.length && records.length && records.length <= 50000);
  return { header, records };
}

function read(bytes: Uint8Array, map: Mapping) {
  const { header, records } = bankTable(bytes);
  const names = Object.values(map.columns);
  const required = ["account","date","debit","credit","reference","event"];
  const allowed = [...required,"balance","shared","original","peer","currency","base_amount"];
  check(required.every(k => Object.hasOwn(map.columns, k)) && Object.keys(map.columns).every(k => allowed.includes(k)) &&
    names.every(k => header.includes(k)) && new Set(names).size === names.length);
  const errors: { line: number; reason: string }[] = [];
  const entries = records.flatMap((fields, i) => {
    const raw: Record<string,string> = Object.fromEntries(header.map((name, j) => [name, fields[j]!]));
    const get = (name: keyof Columns) => map.columns[name] ? raw[map.columns[name]!]!.trim() : "";
    const account = lookup(map.accounts, get("account"));
    const peer = lookup(map.accounts, get("peer"));
    const event = lookup(map.events, get("event"));
    const reference = get("reference"), shared = get("shared"), original = get("original"), date = get("date");
    const debit = cents(get("debit") || "0"), credit = cents(get("credit") || "0");
    const baseAmount = get("base_amount") ? cents(get("base_amount")) : null;
    const balance = get("balance") ? cents(get("balance")) : null;
    if (debit === undefined || credit === undefined || baseAmount === undefined || balance === undefined ||
        !Number.isSafeInteger(debit + credit)) {
      errors.push({ line: i + 2, reason: "金额或余额格式错误或越界" });
      return [];
    }
    const review: string[] = [];
    if (!account) review.push("missing_account");
    if (!validDate(date) || date.slice(0,7) !== map.month) review.push("invalid_period");
    if (map.columns.currency && get("currency") !== map.currency) review.push("currency_mismatch");
    if (!id(reference) || shared.length > 256 || original.length > 256) review.push("invalid_reference");
    if (!event) review.push("unknown_event");
    if (debit < 0 || credit < 0 || (debit > 0) === (credit > 0)) review.push("invalid_amount_sides");
    // Outflow reduces a deposit but increases the amount owed on a card.
    const out = (debit > 0) === (account?.debit === "out");
    const card = account?.kind === "credit_card";
    const repayment = event === "credit_repayment";
    if (repayment && (!peer || peer.kind === account?.kind || !shared)) review.push("repayment_route");
    if (event && out !== (event === "expense" || (repayment && !card))) review.push("direction_conflict");
    const amount = safe(debit + credit);
    if (baseAmount !== null && (baseAmount < 0 || (amount > 0 && baseAmount <= 0))) review.push("invalid_fx_amount");
    if (map.base_currency) {
      if (map.currency !== map.base_currency) {
        if (baseAmount === null && (map.fx_rate_num === undefined || map.fx_rate_den === undefined)) {
          review.push("missing_fx_conversion");
        }
      } else if (
        (baseAmount !== null && baseAmount !== amount) ||
        map.fx_rate_num !== undefined ||
        map.fx_rate_den !== undefined
      ) {
        review.push("invalid_fx_amount");
      }
    }
    const delta = !account || review.includes("invalid_amount_sides") || review.includes("currency_mismatch")
      ? null : out === card ? amount : -amount;
    const key = JSON.stringify([account?.source_account_id, event, reference]);
    const row = {
      source_account_id: account?.source_account_id, bank_ref_no: reference, occurred_on: date,
      currency: map.currency, amount_cents: amount, direction: repayment ? "transfer" : event,
      external_trade_no: shared || undefined, raw_payload: raw,
      transfer_type: repayment ? event : undefined,
      from_account_id: repayment ? (card ? peer : account)?.funding_account_id : undefined,
      to_account_id: repayment ? (card ? account : peer)?.funding_account_id : undefined,
      funding_account_id: repayment ? undefined : account?.funding_account_id,
      destination_account_id: event === "refund" || event === "income" ? account?.funding_account_id : undefined,
      ...(baseAmount !== null
        ? { base_amount_cents: baseAmount }
        : map.fx_rate_num !== undefined && map.fx_rate_den !== undefined
          ? { fx_rate_num: map.fx_rate_num, fx_rate_den: map.fx_rate_den }
          : {}),
      ...(event === "refund" ? { external_refund_no: reference, original_external_order_no: original || undefined } : {}),
      ...(event === "income" ? { income_type: "real_income" } : {}),
    };
    const version = requestHash(JSON.parse(JSON.stringify(row)));
    return { line: i + 2, key, version, account, event, delta, balance, shared, review,
      row: { ...row, source_row_key: digest(key, version) }, disposition: "new" as "new" | "duplicate" | "linked" | "counterpart",
      target_count: 0, targets: [] as string[] };
  });
  return { entries, errors };
}
type Entry = ReturnType<typeof read>["entries"][number];

function resolvedBaseCents(row: {
  amount_cents: number;
  base_amount_cents?: number | undefined;
  fx_rate_num?: number | undefined;
  fx_rate_den?: number | undefined;
}): number | null {
  if (row.base_amount_cents !== undefined) return row.base_amount_cents;
  if (row.fx_rate_num !== undefined && row.fx_rate_den !== undefined) {
    const den = BigInt(row.fx_rate_den);
    return safe(Number((BigInt(row.amount_cents) * BigInt(row.fx_rate_num) + den / 2n) / den));
  }
  return null;
}

function reconcile(entries: Entry[], evidence: Evidence[]) {
  for (const group of index(entries, e => e.key).values()) {
    if (group.length === 1) continue;
    if (group.some(e => e.review.length || e.version !== group[0]!.version)) {
      for (const e of group) e.review.push("source_conflict");
    } else for (const e of group.slice(1)) e.disposition = "duplicate";
  }
  const unique = entries.filter(e => e.disposition !== "duplicate");
  // A4 treats reuse of a financial reference by a different source account as a conflict.
  for (const group of index(unique, e => JSON.stringify([e.event, e.row.bank_ref_no])).values()) {
    if (new Set(group.map(e => e.row.source_account_id)).size > 1) {
      for (const e of group) e.review.push("source_account_conflict");
    }
  }
  for (const group of index(unique.filter(e => e.shared), e => JSON.stringify([e.event, e.shared])).values()) {
    if (group.length === 1) {
      const only = group[0]!;
      if (only.event === "credit_repayment") only.review.push("missing_counterpart");
      continue;
    }
    const [a,b] = group;
    if (group.length === 2 && a && b && !a.review.length && !b.review.length &&
        a.event === "credit_repayment" && a.account !== b.account &&
        a.row.from_account_id === b.row.from_account_id && a.row.to_account_id === b.row.to_account_id &&
        a.row.amount_cents === b.row.amount_cents && a.row.occurred_on === b.row.occurred_on) {
      if (resolvedBaseCents(a.row) !== resolvedBaseCents(b.row)) {
        a.review.push("fx_mismatch");
        b.review.push("fx_mismatch");
      } else {
        (a.account?.kind === "credit_card" ? a : b).disposition = "counterpart";
      }
    } else for (const e of group) e.review.push("shared_conflict");
  }
  const exact = index(evidence.filter(e => e.shared), e => JSON.stringify([e.event, e.shared]));
  const weak = index(evidence, e => JSON.stringify([e.event,e.date,e.currency,e.amount_cents]));
  for (const e of unique) {
    if (e.review.length || e.disposition === "counterpart") continue;
    const row = e.row;
    const candidates = exact.get(JSON.stringify([e.event,e.shared]));
    const possible = candidates ?? weak.get(JSON.stringify([e.event,row.occurred_on,row.currency,row.amount_cents]));
    if (!possible) continue;
    e.target_count = possible.length;
    e.targets = possible.slice(0, 10).map(x => x.target);
    const hit = candidates?.[0];
    if (!hit || possible.length !== 1 || hit.split || hit.locked || hit.amount_cents !== row.amount_cents ||
        hit.currency !== row.currency || hit.funding_account_id !== (row.from_account_id ?? row.funding_account_id) ||
        hit.peer_account_id !== row.to_account_id) e.review.push("candidate");
    else e.disposition = "linked";
  }
}

function statement(account: Account, entries: Entry[], unknown: boolean, running: boolean) {
  const issues = new Set<string>();
  if (unknown) issues.add("unassigned_rows");
  if (!entries.length || account.opening_cents == null || account.closing_cents == null) issues.add("missing_evidence");
  let previous = "";
  let movement: number | null = 0;
  const ordered = entries.filter(e => e.disposition !== "duplicate");
  if (ordered[0] && ordered[0].row.occurred_on > ordered.at(-1)!.row.occurred_on) ordered.reverse();
  for (const e of ordered) {
    if (e.row.occurred_on < previous) issues.add("out_of_order");
    previous = e.row.occurred_on;
    if (e.review.length) issues.add("needs_review");
    movement = movement === null || e.delta === null ? null : safe(movement + e.delta);
    if (running && (movement === null || e.balance === null || account.opening_cents == null ||
        safe(account.opening_cents + movement) !== e.balance)) issues.add("running_balance");
  }
  const difference = movement === null || account.opening_cents == null || account.closing_cents == null ? null :
    safe(account.closing_cents - safe(account.opening_cents + movement));
  if (difference) issues.add("closing_balance");
  return { ...account, movement_cents: movement, difference_cents: difference, issues: [...issues],
    arithmetic_ok: !issues.size, lines: entries.map(e => e.line) };
}

function prepare(bytes: Uint8Array, map: Mapping) {
  check(Object.keys(map).every(k => ["space_id","source_platform","month","currency","base_currency","columns","accounts","events","evidence","fx_rate_num","fx_rate_den"].includes(k)));
  check(map.base_currency === undefined || /^[A-Z]{3}$/.test(map.base_currency));
  check((map.fx_rate_num === undefined) === (map.fx_rate_den === undefined) &&
    (map.fx_rate_num === undefined || (safe(map.fx_rate_num) > 0 && safe(map.fx_rate_den!) > 0)));
  check(id(map.space_id) && /^[\w-]{1,128}$/.test(map.space_id) && id(map.source_platform) &&
    map.source_platform.length <= 64 && /^[A-Z]{3}$/.test(map.currency) && validDate(map.month + "-01"));
  const accounts = Object.values(map.accounts);
  check(accounts.length && !Array.isArray(map.accounts) && Object.keys(map.accounts).every(id) &&
    new Set(accounts.map(a => a.source_account_id)).size === accounts.length &&
    new Set(accounts.map(a => a.funding_account_id)).size === accounts.length &&
    accounts.every(a => id(a.source_account_id) && id(a.funding_account_id) &&
      ["deposit","credit_card"].includes(a.kind) && ["in","out"].includes(a.debit) &&
      [a.opening_cents,a.closing_cents].every(n => n === undefined || Number.isSafeInteger(n))));
  check(!Array.isArray(map.events) && Object.keys(map.events).every(id) &&
    Object.values(map.events).every(v => events.includes(v)));
  const evidence = map.evidence ?? [];
  check(Array.isArray(evidence) && evidence.every(x => x.space_id === map.space_id && id(x.target) &&
    id(x.funding_account_id) && validDate(x.date) && events.includes(x.event) && safe(x.amount_cents) > 0 &&
    id(x.currency) && (x.shared === undefined || x.shared === "" || id(x.shared)) &&
    (x.split === undefined || typeof x.split === "boolean") && (x.locked === undefined || typeof x.locked === "boolean")) && new Set(evidence.map(x => x.target)).size === evidence.length);
  const { entries, errors } = read(bytes, map);
  reconcile(entries, evidence);
  const grouped = index(entries, e => e.account?.source_account_id ?? "");
  const balances = accounts.map(a => statement(a, grouped.get(a.source_account_id) ?? [], grouped.has("") || errors.length > 0, !!map.columns.balance));
  const rows = entries.filter(e => !e.review.length && e.disposition === "new").map(e => e.row);
  const hash = sha(bytes);
  const summary = { space_id: map.space_id, source_platform: map.source_platform, month: map.month, currency: map.currency,
    source_file_sha256: hash, balances, total: entries.length + errors.length, errors, error_count: errors.length, proposed: rows.length,
    linked: entries.filter(e => e.disposition === "linked").length,
    duplicates: entries.filter(e => e.disposition === "duplicate").length,
    counterparts: entries.filter(e => e.disposition === "counterpart").length,
    review: entries.filter(e => e.review.length).map(e => ({ line: e.line, reasons: e.review })) };
  if (!balances.every(b => b.arithmetic_ok)) return { summary, entries };
  const bodies = chunks(rows);
  const chunk_hashes = bodies.map(body => requestHash(JSON.parse(body).rows));
  const binding = digest("local-bank-v1", hash, map, chunk_hashes, entries.map(e => [e.disposition,e.targets]));
  if (!rows.length) return { summary, entries, plan: {
    metadata: null, request_hash: null, key: null, bodies, confirmation: digest("local-evidence", binding),
  } };
  const metadata = { space_id: map.space_id, source_platform: map.source_platform, source_layer: "bank_statement",
    source_file_sha256: hash, chunk_hashes, filename: "bank-" + bodies.length + "-" + binding + ".csv" };
  const request_hash = requestHash(metadata);
  const key = digest("imports:draft", request_hash);
  return { summary, entries, plan: { metadata, request_hash, key, bodies, confirmation: digest("local-draft", key) } };
}

export function preview(bytes: Uint8Array, map: Mapping) {
  const { summary, entries, plan } = prepare(bytes, map);
  return { summary, entries, confirmation: plan?.confirmation, request_hash: plan?.request_hash };
}

export function draft(bytes: Uint8Array, map: Mapping, confirmation: string) {
  const { summary, entries, plan } = prepare(bytes, map);
  if (!plan || plan.confirmation !== confirmation) throw new Error("请重新核对本地预览");
  const { metadata, request_hash, key, bodies } = plan;
  return { status: "local_draft", summary, entries, metadata, request_hash, key, bodies };
}

// Rebuild from the original bytes for each upload. Never trust an editable local draft.
export function uploadPlan(bytes: Uint8Array, map: Mapping, origin: string) {
  const destination = target(origin, map.space_id);
  const { summary, entries, plan } = prepare(bytes, map);
  if (!plan) return { destination, summary, entries };
  // Transfer credits follow their debit so the server can link both observations.
  const rows = entries.filter(e => e.disposition !== "duplicate")
    .sort((a,b) => Number(a.disposition === "counterpart") - Number(b.disposition === "counterpart"))
    .map(e => ({ ...e.row, bank_csv: e.disposition, bank_kind: e.account!.kind,
      evidence_target: e.disposition === "linked" ? e.targets[0] : undefined }));
  const bodies = chunks(rows);
  const chunk_hashes = bodies.map(body => requestHash(JSON.parse(body).rows));
  const binding = digest("bank-upload-v1", destination, plan.confirmation, chunk_hashes);
  const metadata = { origin, space_id: map.space_id, source_platform: map.source_platform, source_layer: "bank_statement",
    source_file_sha256: summary.source_file_sha256, chunk_hashes, filename: "bank-" + bodies.length + "-" + binding + ".csv" };
  const request_hash = requestHash(metadata);
  const key = digest("imports:draft", request_hash);
  return { destination, summary, entries, upload: { bodies, metadata, key, request_hash, confirmation: digest("upload", key) } };
}

export function uploadPreview(bytes: Uint8Array, map: Mapping, origin: string) {
  const { upload, ...view } = uploadPlan(bytes, map, origin);
  return { ...view, request_hash: upload?.request_hash, upload_confirmation: upload?.confirmation };
}

export async function uploadBank(bytes: Uint8Array, map: Mapping, origin: string, confirmation: string, pat: string, send = fetch) {
  const { upload } = uploadPlan(bytes, map, origin);
  if (!upload || upload.confirmation !== confirmation) throw new Error("请重新核对本站点与空间的本批上传预览");
  if (!pat.trim()) throw new ImportError("请提供本批草稿授权");
  return client(origin, map.space_id, pat, send).uploadDraft(upload, bytes, undefined, () => {}).catch(uploadFailure);
}
