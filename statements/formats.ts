import { parse } from "csv-parse/browser/esm/sync";
import { bytesToHex } from "@noble/hashes/utils.js";
import { SaxesParser } from "saxes";
import { archive, ImportError, maxInput } from "./archive.ts";
import { decryptWorkbook } from "./office.ts";

export type Platform = "wechat" | "alipay";
export type RecordLine = { line: number; fields: Record<string, string> };
export type StatementReadResult = {
  platform: Platform;
  records: RecordLine[];
  truncatedFooterLines: number;
};

export const headers = {
  wechat: "交易时间 交易类型 交易对方 商品 收/支 金额(元) 支付方式 当前状态 交易单号 商户单号 备注",
  alipay: "交易时间 交易分类 交易对方 对方账号 商品说明 收/支 金额 收/付款方式 交易状态 交易订单号 商家订单号 备注",
};

export { ImportError };

function check(ok: unknown): asserts ok {
  if (!ok) throw new ImportError("账单结构异常，请核对导出版本、表头与列数");
}

/**
 * L-07: Unified CSV text decoder for Alipay CSV and Bank CSV.
 * Prefers strict UTF-8 (stripping UTF-8 BOM), automatically falling back to GB18030.
 */
export function decodeCsvText(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return new TextDecoder("gb18030", { fatal: true, ignoreBOM: false }).decode(bytes);
  }
}

const DASH_SEPARATOR_RE = /^[-－—─━]{3,}$/;
const ALIPAY_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/;
const ALIPAY_FOOTER_PREFIX_RE = /^(?:共\s*\d+|特别提示|提示[:：]|注[:：]|备注说明|合计|汇总|总计|已收入|已支出|导出时间|账单说明|说明[:：]|以上)/;

function isAlipayFooterRow(row: string[], names: string[]): boolean {
  const nonEmpty = row.map((cell) => cell.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return false;
  const timeIdx = names.indexOf("交易时间");
  const amountIdx = names.indexOf("金额");
  const timeVal = timeIdx >= 0 ? (row[timeIdx]?.trim() ?? "") : "";
  const amountVal = amountIdx >= 0 ? (row[amountIdx]?.trim() ?? "") : "";

  if (ALIPAY_TIMESTAMP_RE.test(timeVal)) return false;
  const first = nonEmpty[0]!;
  if (DASH_SEPARATOR_RE.test(first)) return true;
  if (ALIPAY_FOOTER_PREFIX_RE.test(first)) return true;
  if (nonEmpty.length === 1 && !amountVal) return true;
  if (!timeVal && !amountVal) return true;
  return false;
}

/**
 * Verifies that every remaining non-empty row from `startIndex` to EOF is a divider/footer row
 * with no valid transaction timestamp, preventing mid-file malformed rows from silently
 * truncating subsequent valid transactions.
 */
function validateAlipayFooterTail(rows: string[][], startIndex: number, names: string[]): { ok: boolean; count: number } {
  const timeIdx = names.indexOf("交易时间");
  let count = 0;
  for (let rest = startIndex; rest < rows.length; rest += 1) {
    const tail = rows[rest];
    if (!tail || !tail.some((cell) => cell.trim())) continue;
    const timeVal = timeIdx >= 0 ? (tail[timeIdx]?.trim() ?? "") : "";
    if (ALIPAY_TIMESTAMP_RE.test(timeVal) || !isAlipayFooterRow(tail, names)) {
      return { ok: false, count: 0 };
    }
    count += 1;
  }
  return { ok: true, count };
}

// Read OOXML text directly so long identifiers and decimal amounts never pass through Number.
function workbook(buffer: Uint8Array) {
  const files = archive(buffer, "xlsx");
  check(files["xl/workbook.xml"]);
  const decode = (name: string) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(files[name]);
  const shared: string[] = [];
  let remainingText = 64 * 1024 * 1024;
  if (files["xl/sharedStrings.xml"]) {
    const parser = new SaxesParser();
    let value = "", text = false;
    parser.on("opentag", (tag) => {
      if (tag.name === "si") value = "";
      text = tag.name === "t";
    });
    parser.on("text", (part) => { if (text) value += part; });
    parser.on("closetag", (tag) => {
      text = false;
      if (tag.name === "si") {
        check(shared.length < 1_000_000);
        shared.push(value);
      }
    });
    parser.write(decode("xl/sharedStrings.xml")).close();
  }
  const sheets = Object.keys(files).filter((name) => name.startsWith("xl/worksheets/"));
  check(sheets.length === 1 && !/date1904=["'](?:true|1)["']/.test(decode("xl/workbook.xml")));
  const rows: string[][] = [];
  const parser = new SaxesParser();
  let formula = false, cached = false;
  let row: string[] = [], column = 0, value = "", type = "", text = false;
  parser.on("opentag", ({ name, attributes }) => {
    // Formula text is never evaluated. Only the cached value is usable.
    if (name === "f") formula = true;
    if (name === "v") cached = true;
    if (name === "row") {
      row = [];
      const line = Number(attributes.r ?? rows.length + 1);
      check(Number.isInteger(line) && line > rows.length && line < 60000);
      rows[line - 1] = row;
    }
    if (name === "c") {
      const ref = /^([A-Z]{1,2})\d+$/.exec(attributes.r ?? "");
      check(ref);
      column = [...ref[1]!].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1;
      check(column < 128 && row[column] === undefined);
      formula = cached = false;
      type = attributes.t ?? "n";
      value = "";
    }
    text = name === "t" || name === "v";
  });
  parser.on("text", (part) => { if (text) value += part; });
  parser.on("closetag", ({ name }) => {
    text = false;
    if (name !== "c") return;
    if (formula) check(cached && value.length && type !== "e");
    if (type === "s") {
      check(/^\d+$/.test(value) && shared[Number(value)] !== undefined);
      value = shared[Number(value)]!;
    }
    remainingText -= value.length;
    check(remainingText >= 0);
    row[column] = value;
  });
  parser.write(decode(sheets[0]!)).close();
  return rows;
}

export async function readStatementWithMeta(
  format: Platform | "csv" | "xlsx",
  bytes: Uint8Array,
  password?: string,
): Promise<StatementReadResult> {
  let rows: string[][];
  try {
    check(bytes.length <= maxInput);
    if (format === "wechat" || format === "xlsx") {
      if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
        check(bytesToHex(bytes.subarray(0, 8)) === "d0cf11e0a1b11ae1");
        if (!password) throw new ImportError("请提供工作簿解密密码");
        bytes = decryptWorkbook(bytes, password);
      }
      rows = workbook(bytes);
    } else {
      check((bytes[0] !== 0x50 || bytes[1] !== 0x4b) && !bytes.includes(0));
      const csv = decodeCsvText(bytes);
      rows = parse(csv, {
        relax_column_count: true,
        to: 60001,
        max_record_size: 512 * 1024,
        cast(value, context) {
          check(context.index < 128);
          return value;
        },
        record_delimiter: ["\r\n", "\n", "\r"],
      });
    }
  } catch (e) {
    if (e instanceof ImportError) throw e;
    throw new ImportError("文件格式、编码或密码错误");
  }
  check(rows.length <= 60000);
  const candidates: Platform[] = format === "csv" || format === "xlsx" ? ["wechat", "alipay"] : [format];
  const matches = candidates.map(platform => {
    const expected = headers[platform].split(" ");
    const start = rows.findIndex(row => row && expected.every(key => row.some(cell => cell.trim() === key)));
    return { platform, start };
  }).filter(match => match.start >= 0);
  check(matches.length === 1);
  const { platform, start } = matches[0]!;
  const names = rows[start]!.map((cell) => cell.trim());
  check(names.every((name) => name.length <= 128) && new Set(names.filter(Boolean)).size === names.filter(Boolean).length);
  const records: RecordLine[] = [];
  let truncatedFooterLines = 0;

  for (let index = start + 1; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row || !row.some((cell) => cell.trim())) continue;
    // L-07: Gracefully truncate Alipay CSV footer separator / summary lines after data rows,
    // only after verifying that every remaining non-empty row through EOF is a footer row.
    if (platform === "alipay" && records.length > 0 && isAlipayFooterRow(row, names)) {
      const tail = validateAlipayFooterTail(rows, index, names);
      if (!tail.ok) {
        throw new ImportError(`账单第 ${index + 1} 行格式异常，其后仍存在后续记录，已中止截断以防漏账`);
      }
      truncatedFooterLines = tail.count;
      break;
    }
    check(row.every((cell, i) => !cell.trim() || names[i]));
    const fields: Record<string, string> = Object.create(null);
    names.forEach((key, i) => { if (key) fields[key] = row[i] ?? ""; });
    records.push({ line: index + 1, fields });
  }
  check(records.length > 0 && records.length <= 50000);
  return { platform, records, truncatedFooterLines };
}

export async function readStatement(platform: Platform, bytes: Uint8Array, password?: string) {
  return (await readStatementWithMeta(platform, bytes, password)).records;
}
