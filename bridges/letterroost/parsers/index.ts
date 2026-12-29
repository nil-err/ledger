import { preview, type Mapping as Bank } from "../../../statements/bank/statement";
import { mapping, prepareFile } from "../../../statements/statement";
import type { Rule } from "../config";
import type { Attachment, Envelope, Message } from "../letterroost-client";

type Original = Attachment & { bytes: Uint8Array };
type Row = { raw_payload: Record<string, string>; [key: string]: unknown };
export type Evidence = {
  month: string; account_id: string; currency: string;
  opening_cents: number; closing_cents: number; debit_cents: number; credit_cents: number;
};
export type Parsed = {
  original?: Original;
  layer?: "payer_channel" | "bank_statement";
  rows: Row[];
  evidence?: Evidence;
};
type Input = {
  rule: Rule; envelope: Envelope; profile?: Record<string, unknown> | undefined;
  message?: Message | undefined; attachment?: Original;
};

export interface StatementMailParser {
  parse(input: Input): Promise<Parsed>;
}

function capture(pattern: string, body: string) {
  const matches = body.matchAll(new RegExp(pattern, "gu"));
  const value = matches.next().value?.[1]?.trim();
  if (!value || !matches.next().done) throw Error("Missing or ambiguous statement field");
  return value;
}

function cents(text: string, signed = false) {
  if (!/^-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(text)) throw Error("Invalid amount");
  const [units, fraction = ""] = text.replaceAll(",", "").split(".");
  const value = Number(units! + fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(value) || (!signed && value < 0)) throw Error("Invalid amount");
  return value;
}

function balances({ rule, message, envelope }: Input) {
  const patterns = rule.patterns!;
  const body = (message ? message.text_body : envelope.message.text_body) ?? "";
  const month = capture(patterns.month, body);
  if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month)) throw Error("Invalid statement month");
  return { month, opening_cents: cents(capture(patterns.opening, body), true),
    closing_cents: cents(capture(patterns.closing, body), true) };
}

const creditCardSummary: StatementMailParser = {
  async parse(input) {
    const { rule, message, envelope } = input;
    const body = (message ? message.text_body : envelope.message.text_body) ?? "";
    const { debit, credit } = rule.patterns!;
    return { rows: [], evidence: { ...balances(input), account_id: rule.funding_account_id!, currency: rule.currency!,
      debit_cents: cents(capture(debit!, body)), credit_cents: cents(capture(credit!, body)) } };
  },
};

// Web profiles deliberately omit balances. Require the matching account and
// the same arithmetic checks as interactive bank imports before staging rows.
function bankRows(input: Input, bytes: Uint8Array) {
  const { rule, profile } = input;
  if (!rule.bank_kind || profile?.kind !== "bank") return [];
  const { month, ...amounts } = balances(input);
  const saved = profile as unknown as Bank;
  const accounts = Object.entries(saved.accounts).filter(([, account]) => account.source_account_id === rule.source_account_id);
  if (accounts.length !== 1) throw Error("Ambiguous bank profile");
  const [alias, account] = accounts[0]!;
  const result = preview(bytes, {
    space_id: rule.target_space_id, source_platform: rule.source_platform, month,
    currency: saved.currency, columns: saved.columns, events: saved.events,
    accounts: { [alias]: { ...account, ...amounts, kind: rule.bank_kind } },
  });
  if (!result.confirmation) {
    console.warn(JSON.stringify({ event_id: input.envelope.event_id, stage: "parse", category: "bank_review",
      review_count: result.summary.review.length, error_count: result.summary.error_count }));
    return [];
  }
  return result.entries.filter(e => e.disposition === "new")
    .map(e => ({ ...e.row, bank_csv: e.disposition, bank_kind: rule.bank_kind }));
}

const genericOriginal: StatementMailParser = {
  async parse(input) {
    const { attachment, rule, profile } = input;
    if (!attachment) throw Error("Missing original");
    const platform = rule.source_platform;
    const wallet = platform === "wechat" || platform === "alipay";
    const extension = attachment.filename.split(".").pop()?.toLowerCase();
    let rows: Row[] = [];
    if (wallet && (extension === "xlsx" || extension === "csv") && profile) {
      const { kind, ...config } = profile;
      if (kind !== undefined && kind !== "wallet") throw Error("Invalid wallet profile");
      const mapped = mapping({ ...config, source_account_id: rule.source_account_id });
      const bill = await prepareFile(attachment.filename, attachment.bytes, mapped, {});
      if (bill.platform !== platform || bill.error_count) {
        console.warn(JSON.stringify({ event_id: input.envelope.event_id, stage: "parse", category: "wallet_review",
          error_count: bill.error_count }));
      } else rows = bill.rows;
    } else if (!wallet && extension === "csv") {
      try {
        rows = bankRows(input, attachment.bytes);
      } catch {
        console.warn(JSON.stringify({ event_id: input.envelope.event_id, stage: "parse", category: "bank_parse_failed" }));
      }
    }
    return { original: attachment, layer: wallet ? "payer_channel" : "bank_statement", rows };
  },
};

export const parsers: Record<Rule["parser"], StatementMailParser> = {
  "generic-original": genericOriginal,
  "credit-card-summary": creditCardSummary,
};
