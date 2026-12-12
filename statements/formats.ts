import { parse } from "csv-parse/browser/esm/sync";
import { archive, ImportError, maxInput } from "./archive.ts";
import { decryptWorkbook } from "./office.ts";
import { bytesToHex } from "@noble/hashes/utils.js";
import { SaxesParser } from "saxes";

export type Platform = "wechat" | "alipay";
export type RecordLine = { line: number; fields: Record<string, string> };
export const headers = {
  wechat: "交易时间 交易类型 交易对方 商品 收/支 金额(元) 支付方式 当前状态 交易单号 商户单号 备注",
  alipay: "交易时间 交易分类 交易对方 对方账号 商品说明 收/支 金额 收/付款方式 交易状态 交易订单号 商家订单号 备注",
};

export { ImportError };
function check(ok: unknown): asserts ok {
  if (!ok) throw new ImportError("账单结构异常，请核对导出版本、表头与列数");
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
    parser.on("opentag", tag => {
      if (tag.name === "si") value = "";
      text = tag.name === "t";
    });
    parser.on("text", part => { if (text) value += part; });
    parser.on("closetag", tag => {
      text = false;
      if (tag.name === "si") {
        check(shared.length < 1_000_000);
        shared.push(value);
      }
    });
    parser.write(decode("xl/sharedStrings.xml")).close();
  }
  const sheets = Object.keys(files).filter(name => name.startsWith("xl/worksheets/"));
  check(sheets.length === 1 && !/date1904=["'](?:true|1)["']/.test(decode("xl/workbook.xml")));
  const rows: string[][] = [];
  const parser = new SaxesParser();
  let row: string[] = [], column = 0, value = "", type = "", text = false;
  parser.on("opentag", ({ name, attributes }) => {
    check(name !== "f");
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
      type = attributes.t ?? "n";
      value = "";
    }
    text = name === "t" || name === "v";
  });
  parser.on("text", part => { if (text) value += part; });
  parser.on("closetag", ({ name }) => {
    text = false;
    if (name !== "c") return;
    if (type === "s") {
      check(/^\d+$/.test(value) && shared[Number(value)] !== undefined);
      value = shared[Number(value)]!;
    }
    // A small sharedStrings.xml can expand many times through repeated references.
    remainingText -= value.length;
    check(remainingText >= 0);
    row[column] = value;
  });
  parser.write(decode(sheets[0]!)).close();
  return rows;
}

export async function readStatement(platform: Platform, bytes: Uint8Array, password?: string) {
  let rows: string[][];
  try {
    check(bytes.length <= maxInput);
    if (platform === "wechat") {
      if ((bytes[0] !== 0x50 || bytes[1] !== 0x4b)) {
        check(bytesToHex(bytes.subarray(0, 8)) === "d0cf11e0a1b11ae1");
        if (!password) throw new ImportError("请提供工作簿解密密码");
        bytes = decryptWorkbook(bytes, password);
      }
      rows = workbook(bytes);
    } else {
      check((bytes[0] !== 0x50 || bytes[1] !== 0x4b) && !bytes.includes(0));
      const csv = new TextDecoder("gb18030", { fatal: true, ignoreBOM: false }).decode(bytes);
      rows = parse(csv, { relax_column_count: true, to: 60001, max_record_size: 512 * 1024,
        cast(value, context) { check(context.index < 128); return value; },
        record_delimiter: ["\r\n", "\n", "\r"] });
    }
  } catch (e) {
    if (e instanceof ImportError) throw e;
    throw new ImportError("文件格式、编码或密码错误");
  }
  check(rows.length <= 60000);
  const expected = headers[platform].split(" ");
  const start = rows.findIndex(row => row && expected.every(key => row.some(cell => cell.trim() === key)));
  check(start >= 0);
  const names = rows[start]!.map(cell => cell.trim());
  check(names.every(name => name.length <= 128) && new Set(names.filter(Boolean)).size === names.filter(Boolean).length);
  const records: RecordLine[] = [];
  rows.forEach((row, index) => {
    if (index <= start || !row.some(cell => cell.trim())) return;
    check(row.every((cell, i) => !cell.trim() || names[i]));
    const fields: Record<string, string> = Object.create(null);
    names.forEach((key, i) => { if (key) fields[key] = row[i] ?? ""; });
    records.push({ line: index + 1, fields });
  });
  check(records.length > 0 && records.length <= 50000);
  return records;
}
