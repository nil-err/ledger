import { open } from "node:fs/promises";
import { parseArgs } from "node:util";
import { maxInput, ImportError } from "./archive.ts";
import { actionConfirmation, client, localPreview, summary, uploadFailure } from "./batches.ts";
import { mapping, prepareFile } from "./statement.ts";

async function readLocal(path: string, limit: number) {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > limit) throw new ImportError("输入不是普通文件或大小超限");
    const data = Buffer.alloc(stat.size + 1);
    let n = 0;
    while (n < data.length) {
      const { bytesRead } = await file.read(data, n, data.length - n, null);
      if (!bytesRead) break;
      n += bytesRead;
    }
    if (n !== stat.size) throw new ImportError("读取期间文件大小变化，请重新预览");
    return data.subarray(0, n);
  } finally {
    await file.close();
  }
}

export async function main(args: string[], env: NodeJS.ProcessEnv, send = fetch) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    map: { type: "string" }, origin: { type: "string" }, space: { type: "string" }, batch: { type: "string" },
    confirm: { type: "string" }, details: { type: "boolean" },
  } });
  const [action, file] = positionals;
  const { origin, space, batch, confirm } = values;
  const remote = () => client(origin ?? "", space ?? "", env.LEDGER_PAT ?? "", send);
  if (action === "preview" || action === "upload") {
    if (!file || positionals.length !== 2 || (action === "preview" && confirm !== undefined))
      throw new ImportError("请逐批预览一份文件，确认仅用于写操作");
    if (values.details && (action !== "preview" || !process.stdout.isTTY))
      throw new ImportError("逐笔明细仅支持在交互终端预览");
    const config = mapping(values.map === undefined ? {} : JSON.parse((await readLocal(values.map, 1024 * 1024)).toString("utf8")));
    const bill = await prepareFile(file, await readLocal(file, maxInput), config,
      { zip: env.LEDGER_ZIP_PASSWORD, xlsx: env.LEDGER_XLSX_PASSWORD });
    if (action === "preview") {
      const result = localPreview(bill, origin, space, batch);
      if (values.details) {
        for (const item of [{ source_account_id: bill.source ?? null, channel_account_id: bill.channel ?? null }, ...bill.details])
          console.log(JSON.stringify(item).replace(/[\p{Cf}\u007f-\u009f]/gu, "�"));
      }
      console.log(JSON.stringify(result));
    } else {
      if (!env.LEDGER_DRAFT_PAT) throw new ImportError("请提供该批专用的 LEDGER_DRAFT_PAT");
      const draft = await client(origin ?? "", space ?? "", env.LEDGER_DRAFT_PAT, send)
        .upload(bill, batch, id => console.log(JSON.stringify({ batch: id })), confirm).catch(uploadFailure);
      console.log(JSON.stringify(draft));
    }
    return;
  }
  if (positionals.length !== 1 || !batch || values.map !== undefined || values.details ||
    (action !== "status" && action !== "commit" && action !== "rollback"))
    throw new ImportError("用法见 cli/README.md，请指定 preview、upload、status、commit 或 rollback");
  const api = remote();
  if (action === "status") {
    const current = await api.preview(batch);
    console.log(JSON.stringify({ ...summary(current), origin, space,
      commit_confirmation: actionConfirmation("commit", origin!, space!, current),
      rollback_confirmation: actionConfirmation("rollback", origin!, space!, current) }));
  } else {
    console.log(JSON.stringify(summary(await api.finish(action, batch, confirm))));
  }
}

if (import.meta.main) main(process.argv.slice(2), process.env).catch(error => {
  console.error(error instanceof ImportError ? error.message : "操作失败，请检查输入文件、参数或网络。已建批次请核对状态");
  process.exitCode = 1;
});
