import { zipSync, strToU8 } from "fflate";
import iconv from "iconv-lite";
import { headers } from "./formats.ts";

export function xlsx(...data: string[][]) {
  const strings: string[] = [];
  const rows = [["合成示例"], headers.wechat.split(" "), ...data].map((row, index) => {
    const cells = row.map((value, i) => {
      const numeric = index > 1 && (i === 0 || i === 5);
      return `<c r="${String.fromCharCode(65 + i)}${index + 1}"${numeric ? "" : ' t="s"'}><v>${numeric ? value : strings.push(value) - 1}</v></c>`;
    });
    return `<row r="${index + 1}">${cells.join("")}</row>`;
  });
  return Buffer.from(zipSync({
    "xl/workbook.xml": strToU8("<workbook/>"),
    "xl/worksheets/sheet1.xml": strToU8("<worksheet><sheetData>" + rows.join("") + "</sheetData></worksheet>"),
    "xl/sharedStrings.xml": strToU8("<sst>" + strings.map(s => "<si><t>" + s.replaceAll("&","&amp;") + "</t></si>").join("") + "</sst>"),
  }));
}

export function csv(...data: string[][]) {
  const rows = [headers.alipay.split(" "), ...data].map(row =>
    row.map(value => '"' + value.replaceAll('"', '""') + '"').join(",") + ",");
  return iconv.encode("合成示例\r\n" + rows.join("\r\n"), "gb18030");
}
export const wx = ["46000.5", "亲属卡消费", "示例", "日用", "支出", "3.25", "零钱¥1.00\n卡甲¥2.25",
  "已全额退款", "wx_demo", "merchant_demo", "/"];
export const ali = ["2026-05-01 00:12:00", "日用", "示例", "/", '示例, "商品"\n第二行', "支出",
  "1.20", "卡甲&银行立减", "交易成功", "000000000000000000001\t", "order_demo\t", ""];
