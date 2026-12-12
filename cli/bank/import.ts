import { ImportError } from "../archive.ts";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { draft, preview, uploadPreview, uploadBank } from "./statement.ts";

function input(path: string, size: number) {
  const file = statSync(path);
  if (!file.isFile() || file.size > size) throw new Error();
  return readFileSync(path);
}

try {
  const [action, csv, config, option, output, ...extra] = process.argv.slice(2);
  if (!csv || !config || extra.length) throw new Error();
  const bytes = input(csv, 32 * 1024 * 1024);
  const map = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(input(config, 1024 * 1024)));
  if (action === "preview" && !output && (!option || (option === "--details" && process.stdout.isTTY))) {
    const { entries, ...result } = preview(bytes, map);
    console.log(JSON.stringify({ ...result, entries: option ? entries : undefined }, null, 2));
  } else if (action === "draft" && option && output) {
    const result = draft(bytes, map, option);
    writeFileSync(output, JSON.stringify(result), { flag: "wx", mode: 0o600 });
    console.log(JSON.stringify({ status: result.status, request_hash: result.request_hash }));
  } else if (action === "upload-preview" && option && (!output || (output === "--details" && process.stdout.isTTY))) {
    const { entries, ...result } = uploadPreview(bytes, map, option);
    console.log(JSON.stringify({ ...result, entries: output ? entries : undefined }, null, 2));
  } else if (action === "upload" && option && output) {
    console.log(JSON.stringify(await uploadBank(bytes, map, option, output, process.env.LEDGER_DRAFT_PAT ?? "")));
  } else throw new Error();
} catch (error) {
  console.error(error instanceof ImportError ? error.message : "未完成。请核对参数、账单、映射、逐批确认和新文件路径。明细仅限交互终端。");
  process.exitCode = 1;
}
