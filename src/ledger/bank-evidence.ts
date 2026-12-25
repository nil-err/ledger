import { AuthError } from "../auth/identity";
import type { LedgerDb, SqlParam } from "../platform/sqlite";
import type { ActiveSpace } from "./dictionaries";
import {
  linkSourceRecord,
  optionalText,
  requiredText,
  type DraftRow,
  type Plan,
  type SourceRow,
  type Target,
} from "./import-rows";
import { resolveReceiptFx } from "./purchase-amounts";

function resolvedBankBaseAmountCents(
  source: Pick<SourceRow, "currency" | "amount_cents">,
  data: Record<string, unknown>,
  baseCurrency: string,
): number | null {
  const sameCurrency = source.currency === baseCurrency;
  if (sameCurrency) {
    if (data.base_amount_cents == null && data.fx_rate_num == null && data.fx_rate_den == null) {
      return source.amount_cents;
    }
    try {
      return resolveReceiptFx({ ...data, amount_cents: source.amount_cents }, true).base_amount_cents;
    } catch {
      return null;
    }
  }
  if (data.base_amount_cents == null && data.fx_rate_num == null && data.fx_rate_den == null) {
    return null;
  }
  try {
    return resolveReceiptFx({ ...data, amount_cents: source.amount_cents }, false).base_amount_cents;
  } catch {
    return null;
  }
}

export function walletCredit(row: SourceRow): boolean {
  return (
    (row.source_layer === "payer_channel" || row.source_layer === "consumer_channel") &&
    (row.direction === "income" || row.direction === "refund")
  );
}

function bankCandidates(space: ActiveSpace, row: SourceRow, data: Record<string, unknown>) {
  const transfer = row.direction === "transfer";
  const refund = row.direction === "refund";
  const type = transfer ? "transfer" : refund ? "refund" : "income";
  const account = transfer ? data.from_account_id : data.destination_account_id;
  const identity = transfer ? "0" : refund ? "t.external_refund_no = ?2" : "t.external_income_no = ?2";
  const date = transfer ? "transferred_on" : refund ? "refunded_on" : "received_on";
  const route = transfer
    ? "t.from_account_id=?3 AND t.to_account_id=?4 AND t.transfer_type='credit_repayment'"
    : "t.destination_account_id=?3";
  if (walletCredit(row)) {
    const number = refund ? optionalText(data.external_refund_no) ?? row.external_trade_no : row.external_trade_no;
    const sql = `SELECT t.id, t.version, t.manually_edited_at, t.destination_account_id=?3 AS route,
        t.amount_cents=?4 AND t.currency=?5 AND t.${date}=?6 AS same,
        MAX(s.external_trade_no=?2) AS exact_match
      FROM source_records s JOIN source_record_links l ON l.space_id=s.space_id AND l.source_record_id=s.id
      JOIN ${type}s t ON t.space_id=l.space_id AND t.id=l.${type}_id
      WHERE s.space_id=?1 AND s.source_layer='bank_statement' AND s.disposition='linked'
        AND l.link_role='primary' AND t.reconcile_status!='draft_import'
        AND (s.external_trade_no=?2 OR (same AND (route OR ?3 IS NULL OR t.destination_account_id IS NULL)))
      GROUP BY t.id
      ORDER BY exact_match DESC LIMIT 2`;
    return {
      type,
      sql,
      bindings: [
        space.id,
        number,
        (account ?? null) as SqlParam,
        row.amount_cents,
        row.currency,
        row.occurred_on,
      ] as SqlParam[],
    } as const;
  }
  const expectedBase = resolvedBankBaseAmountCents(row, data, space.base_currency);
  const sameExpr =
    row.currency === space.base_currency
      ? `t.amount_cents=?5 AND t.currency=?6 AND t.${date}=?7`
      : `t.amount_cents=?5 AND t.currency=?6 AND t.${date}=?7 AND (?11 IS NOT NULL AND t.base_amount_cents=?11)`;
  const sql = `SELECT t.id, t.version, t.manually_edited_at, (${route}) AS route,
    (${sameExpr}) AS same,
    (${identity} OR EXISTS (SELECT 1 FROM source_record_links l JOIN source_records s
      ON s.space_id=l.space_id AND s.id=l.source_record_id
      WHERE l.space_id=t.space_id AND l.${type}_id=t.id AND l.link_role!='conflict_target'
      AND s.external_trade_no=?2 AND json_extract(s.planned_action_json,'$.data.bank_csv') IS NOT 'counterpart')) AS exact_match
    FROM ${type}s t WHERE t.space_id=?1 ${transfer ? "" : "AND t.reconcile_status!='draft_import'"}
    AND (exact_match OR (route AND same AND NOT EXISTS (
      SELECT 1 FROM source_record_links l JOIN source_records s ON s.space_id=l.space_id AND s.id=l.source_record_id
      WHERE l.space_id=t.space_id AND l.${type}_id=t.id AND l.link_role='primary'
        AND s.source_layer='bank_statement' AND s.source_platform=?8
        AND json_extract(s.source_event_key,'$[1]')=?9 AND s.bank_ref_no!=?10))) ORDER BY exact_match DESC LIMIT 2`;
  const bindings: SqlParam[] = [
    space.id,
    row.external_trade_no,
    (account ?? null) as SqlParam,
    (data.to_account_id ?? null) as SqlParam,
    row.amount_cents,
    row.currency,
    row.occurred_on,
    row.source_platform,
    (data.source_account_id ?? null) as SqlParam,
    row.bank_ref_no,
    ...(row.currency === space.base_currency ? [] : [expectedBase]),
  ];
  return { type, sql, bindings } as const;
}

export function assertNewBankEntryInTx(
  db: LedgerDb,
  space: ActiveSpace,
  row: SourceRow,
  data: Record<string, unknown>,
): void {
  const { sql, bindings } = bankCandidates(space, row, data);
  if (db.get(`SELECT 1 FROM (${sql}) LIMIT 1`, ...bindings)) {
    throw new AuthError(409, "import_batch_changed");
  }
}

export function bankEvidence(
  db: LedgerDb,
  space: ActiveSpace,
  row: SourceRow,
  data: Record<string, unknown>,
): Plan | null {
  if (!walletCredit(row) && (row.source_layer !== "bank_statement" || !data.bank_csv || row.direction === "expense")) {
    return null;
  }
  const counterpart = data.bank_csv === "counterpart";
  const required = counterpart || data.bank_csv === "linked";
  const { type, sql, bindings } = bankCandidates(space, row, data);
  const candidates = db.all<{
    id: string;
    version: number;
    manually_edited_at: string | null;
    route: number;
    same: number;
    exact_match: number;
  }>(sql, ...bindings);
  const [first, second] = candidates;
  if (!first && !required) return null;
  if (
    first?.exact_match &&
    !second?.exact_match &&
    !first.manually_edited_at &&
    first.route &&
    first.same &&
    (data.bank_csv !== "linked" || data.evidence_target === first.id)
  ) {
    return { kind: "linked", targets: [{ type, id: first.id }], versions: { [first.id]: first.version } };
  }
  return { kind: "revision", targets: [], lock: "bank_evidence_conflict" };
}

export function applyEvidenceLinkInTx(
  db: LedgerDb,
  space: ActiveSpace,
  row: SourceRow,
  target: Target,
  version: number,
  now: string,
  data: Record<string, unknown>,
): void {
  if (walletCredit(row)) {
    const { sql, bindings } = bankCandidates(space, row, data);
    const ok = db.get(
      `SELECT 1 WHERE (SELECT COUNT(*)=1 AND MAX(id=?7 AND version=?8 AND route AND same AND manually_edited_at IS NULL)
       FROM (${sql}) WHERE exact_match)`,
      ...bindings,
      target.id,
      version,
    );
    if (!ok) throw new AuthError(409, "import_batch_changed");
  } else {
    const ok = db.get(
      `SELECT 1 FROM ${target.type}s WHERE space_id=? AND id=? AND version=?`,
      space.id,
      target.id,
      version,
    );
    if (!ok) throw new AuthError(409, "import_batch_changed");
  }
  linkSourceRecord(db, space.id, row.id, target, "primary", now);
}

function transferPairKey(source: SourceRow, data: Record<string, unknown>): string {
  return JSON.stringify([
    source.external_trade_no ?? "",
    data.from_account_id ?? "",
    data.to_account_id ?? "",
    source.occurred_on,
    source.currency,
    source.amount_cents,
  ]);
}

export function planBankRows(
  db: LedgerDb,
  space: ActiveSpace,
  incoming: (DraftRow & { review?: Plan })[],
  restricted: boolean,
): void {
  const bankRows = incoming.filter((row) => row.data.bank_csv);
  if (bankRows.length) validateBankRows(db, space.id, bankRows, restricted);
  const chunkPrimaryTransfers = new Map<string, Array<number | null>>();
  for (const row of incoming) {
    if (row.source.direction !== "transfer" || row.data.bank_csv === "counterpart") continue;
    const key = transferPairKey(row.source, row.data);
    const list = chunkPrimaryTransfers.get(key) ?? [];
    list.push(resolvedBankBaseAmountCents(row.source, row.data, space.base_currency));
    chunkPrimaryTransfers.set(key, list);
  }
  for (const row of incoming) {
    if (row.review || (!row.data.bank_csv && !walletCredit(row.source))) continue;
    if (row.data.bank_csv === "counterpart" && row.source.direction === "transfer") {
      const counterpartBase = resolvedBankBaseAmountCents(row.source, row.data, space.base_currency);
      if (counterpartBase === null) {
        row.review = { kind: "revision", targets: [], lock: "bank_evidence_conflict" };
        continue;
      }
      const key = transferPairKey(row.source, row.data);
      const stagedPrimaryBases: Array<number | null> = [...(chunkPrimaryTransfers.get(key) ?? [])];
      if (row.source.external_trade_no) {
        const priorRows = db.all<{ amount_cents: number; currency: string; planned_action_json: string | null }>(
          `SELECT amount_cents, currency, planned_action_json FROM source_records
           WHERE space_id=? AND import_batch_id=? AND direction='transfer'
             AND external_trade_no=? AND occurred_on=? AND currency=? AND amount_cents=?
             AND json_extract(planned_action_json,'$.data.bank_csv') IS NOT 'counterpart'`,
          space.id,
          row.source.import_batch_id,
          row.source.external_trade_no,
          row.source.occurred_on,
          row.source.currency,
          row.source.amount_cents,
        );
        for (const prior of priorRows) {
          if (!prior.planned_action_json) continue;
          const parsed = JSON.parse(prior.planned_action_json) as { data?: Record<string, unknown> };
          const priorData = parsed.data;
          if (
            priorData &&
            priorData.from_account_id === row.data.from_account_id &&
            priorData.to_account_id === row.data.to_account_id
          ) {
            stagedPrimaryBases.push(resolvedBankBaseAmountCents(prior, priorData, space.base_currency));
          }
        }
      }
      if (stagedPrimaryBases.length > 0) {
        if (stagedPrimaryBases.length === 1 && stagedPrimaryBases[0] === counterpartBase) {
          row.review = { kind: "linked", targets: [] };
        } else {
          row.review = { kind: "revision", targets: [], lock: "bank_evidence_conflict" };
        }
      } else {
        row.review = bankEvidence(db, space, row.source, row.data) ?? {
          kind: "revision",
          targets: [],
          lock: "bank_evidence_conflict",
        };
      }
    } else {
      const evidence = bankEvidence(db, space, row.source, row.data);
      if (evidence) row.review = evidence;
    }
  }
}

function matchesBankAccount(
  account: { funding_subtype: string; currency: string } | undefined,
  subtype: "credit_card" | "debit_card",
  currency: string,
): boolean {
  return Boolean(account && account.funding_subtype === subtype && account.currency === currency);
}

function validateBankRows(db: LedgerDb, space: string, incoming: DraftRow[], restricted: boolean): void {
  const accounts = new Map(
    db
      .all<{ id: string; funding_subtype: string; currency: string }>(
        `SELECT id, funding_subtype, currency FROM accounts
         WHERE space_id=? AND account_kind='funding_account' AND is_archived=0`,
        space,
      )
      .map((a) => [a.id, a]),
  );
  for (const { data, source } of incoming) {
    if (!restricted || source.source_layer !== "bank_statement") throw new AuthError(403, "draft_grant_forbidden");
    requiredText(data.source_account_id);
    if (
      !source.bank_ref_no ||
      !["credit_card", "deposit"].includes(requiredText(data.bank_kind)) ||
      !["new", "linked", "counterpart"].includes(requiredText(data.bank_csv)) ||
      (data.bank_csv === "counterpart" && source.direction !== "transfer")
    ) {
      throw new AuthError(400, "invalid_bank_evidence");
    }
    const kind = data.bank_kind === "credit_card" ? "credit_card" : "debit_card";
    if (
      !/^[A-Z]{3}$/.test(source.currency) ||
      (source.direction === "transfer"
        ? !matchesBankAccount(accounts.get(requiredText(data.from_account_id)), "debit_card", source.currency) ||
          !matchesBankAccount(accounts.get(requiredText(data.to_account_id)), "credit_card", source.currency) ||
          data.transfer_type !== "credit_repayment"
        : !matchesBankAccount(accounts.get(requiredText(data.funding_account_id)), kind, source.currency) ||
          (source.direction !== "expense" && data.destination_account_id !== data.funding_account_id))
    ) {
      throw new AuthError(400, "invalid_bank_account");
    }
  }
}
