import { computeRequestHash } from "../src/ledger/idempotency";
import { zipSync, unzipSync } from "fflate";
import iconv from "iconv-lite";
import office from "officecrypto-tool";
import { expect, it, vi } from "vitest";
import { prepare, prepareFile } from "./statement.ts";
import { client, localPreview } from "./batches.ts";
import { ali, csv, wx, xlsx } from "./fixtures.ts";

const origin = "https://ledger.example.com";
const space = "space_demo";
const source = { source_account_id: "source_demo" };
const zip = (name: string, bytes = csv(ali)) => Buffer.from(zipSync({ [name]: bytes }));

it("unlocks a synthetic ZipCrypto CSV verified independently with Python zipfile", async () => {
  const bytes = Buffer.from(
    "UEsDBBQAAQAAAIhmjF01/dJKwQAAALUAAAAIAAAAYmlsbC5jc3aJXq26QnWu67KpptR/uzpINi3mCfXEA1CNYay3kSWyie3FbS5I1gIaxuNPWJzm6vyX/HWJtdE3VRalGymea5N9BQo+ghIYeyOuQAjE9EprGXMoYYGdio9v/Yk3AUTFMdHWZgDMnN7NjcikrR6Y/FPQtuLwesBGqsdy7BTTFwXyDHYByelXW72y7213Tacnz4dCpxwVkgKHrMiq3C19Hi1C/n69CJqYHvFl/PC4KSGqUqwRSkOIrNlbU6jdPjraoIU3UEsBAhQDFAABAAAAiGaMXTX90krBAAAAtQAAAAgAAAAAAAAAAAAAAIABAAAAAGJpbGwuY3N2UEsFBgAAAAABAAEANgAAAOcAAAAAAA==", "base64");
  const read = (zip?: string) => prepareFile("demo.zip", bytes, {}, { zip });
  await expect(read()).rejects.toThrow("密码");
  await expect(read("bad")).rejects.toThrow("密码");
  expect((await read("synthetic")).rows[0]).toMatchObject({ external_trade_no: "demo", amount_cents: 120 });
});

it("accepts a single Office-encrypted workbook with a separate password", async () => {
  const bytes = zip("示例.xlsx", office.encrypt(xlsx(wx), { type: "standard", password: "sample" }));
  await expect(prepareFile("demo.zip", bytes, {}, { zip: "sample" })).rejects.toThrow("密码");
  const bill = await prepareFile("demo.zip", bytes, {}, { xlsx: "sample" });
  expect(bill.rows[0]?.amount_cents).toBe(325);
});

it("selects one nested statement despite comments and metadata, and recognizes wallet headers", async () => {
  const wechat = Buffer.from(["交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注",
    wx.map(v => '"' + v + '"').join(",")].join("\n"));
  const zip = Buffer.from(zipSync({ "demo/": new Uint8Array(), "demo/test.csv": wechat,
    "__MACOSX/._test.csv": csv(ali), "notes.txt": Buffer.from("demo") }));
  zip.writeUInt16LE(4, zip.length - 2);
  const bill = await prepareFile("demo.zip", Buffer.concat([zip, Buffer.from("note")]), {}, {});
  expect(bill.platform).toBe("wechat");
  expect(bill.rows[0]?.amount_cents).toBe(325);
});

it("reads the cached XLSX amount without evaluating the formula", async () => {
  const files = unzipSync(xlsx(wx));
  const path = "xl/worksheets/sheet1.xml";
  const xml = Buffer.from(files[path]!).toString().replace("<v>3.25</v>", "<f>1+1</f><v>3.25</v>");
  files[path] = Buffer.from(xml);
  expect((await prepareFile("demo.xlsx", zipSync(files), {}, {})).rows[0]?.amount_cents).toBe(325);
  files[path] = Buffer.from(xml.replace("<v>3.25</v>", ""));
  await expect(prepareFile("demo.xlsx", zipSync(files), {}, {})).rejects.toThrow();
});

it("rejects unsafe paths, symlinks, duplicates, nested or mislabeled files, forged size and CRC", async () => {
  const symlink = zip("demo.csv");
  symlink.writeUInt16LE(0xa000, symlink.readUInt32LE(symlink.length - 6) + 40);
  const forged = zip("demo.csv");
  forged.writeUInt32LE(1, 22);
  forged.writeUInt32LE(1, forged.readUInt32LE(forged.length - 6) + 24);
  const corrupt = zip("demo.csv");
  corrupt.writeUInt32LE(0, 14);
  corrupt.writeUInt32LE(0, corrupt.readUInt32LE(corrupt.length - 6) + 16);
  const multi = Buffer.from(zipSync({ "a.csv": csv(ali), "b.csv": csv(ali) }));
  for (const input of [symlink, forged, corrupt, multi, zip("../a.csv"), zip("a\\b.csv"), zip("C:a.csv"),
    zip("demo.zip", zip("a.csv")), zip("a.xlsx"), zip("a.csv", xlsx(wx)), zip("a.csv", zip("b.csv"))])
    await expect(prepareFile("demo.zip", input, {}, {})).rejects.toThrow();
});

it("binds unused mapping entries and normalized rows, retries creation with the same key and stops at draft", async () => {
  const input = csv(ali);
  const bill = await prepare("alipay", input, source);
  const confirmation = localPreview(bill, origin, space).upload_confirmation;
  const requests: string[] = [], keys: string[] = [];
  let batch: Record<string, unknown> = {};
  const api = client(origin, space, "synthetic", async (url, init) => {
    const path = new URL(String(url)).pathname;
    requests.push(path);
    const key = new Headers(init?.headers).get("Idempotency-Key");
    if (path === "/api/imports/batches") {
      expect(key).toMatch(/^[a-f0-9]{64}$/);
      keys.push(key!);
      batch = { ...JSON.parse(String(init?.body)), status: "draft", id: "demo", chunk_count: 1 };
      if (keys.length === 1) throw Error("lost");
      expect(await computeRequestHash(JSON.parse(String(init?.body)))).toBe(localPreview(bill, origin, space).request_hash);
    } else if (path.endsWith("/chunks")) {
      expect(key).toBeNull();
      const chunk = JSON.parse(String(init?.body));
      expect(batch.chunk_hashes).toEqual([await computeRequestHash(chunk.rows)]);
      return Response.json({ batch_id: "demo", chunk_index: 0, accepted_count: 1 });
    }
    return Response.json(batch);
  });
  const upload = (statement: typeof bill) => api.upload(statement, undefined, () => {}, confirmation);
  await expect(upload(await prepare("alipay", input, { ...source, accounts: { unused: "cash" } }))).rejects.toThrow("确认");
  await expect(upload({ ...bill, rows: [{ ...bill.rows[0]!, amount_cents: 1 }] })).rejects.toThrow("确认");
  expect(requests).toEqual([]);
  await expect(upload(bill)).rejects.toThrow("lost");
  expect((await upload(bill)).status).toBe("draft");
  expect(keys[0]).toBe(keys[1]);
  expect(requests).toEqual(["/api/imports/batches", "/api/imports/batches",
    "/api/imports/batches/demo/original", "/api/imports/batches/demo/chunks"]);
  await expect(api.finish("commit", "demo", confirmation)).rejects.toThrow("确认");
  expect(requests.some(path => path.endsWith("/commit"))).toBe(false);
});

it("stops immediately on revoked access and never sends the second chunk", async () => {
  const rows = Array.from({ length: 51 }, (_, i) => {
    const row = [...ali];
    row[9] = "sample_" + i;
    return row;
  });
  const bill = await prepare("alipay", csv(...rows), source);
  const attempts: number[] = [];
  const api = client(origin, space, "synthetic", async (url, init) => {
    if (init?.method === "PUT") return new Response(null, { status: 204 });
    const body = JSON.parse(String(init?.body));
    if (String(url).includes("/chunks")) {
      attempts.push(body.chunk_index);
      return new Response("sensitive_example", { status: 403 });
    }
    return Response.json({ ...body, id: "draft_demo", status: "draft" });
  });
  await expect(api.upload(bill, undefined, () => {}, localPreview(bill, origin, space).upload_confirmation))
    .rejects.toThrow(/^M2 请求失败 HTTP 403$/);
  expect(attempts).toEqual([0]);
});

it("issues upload confirmation for held statements (as needs_review) but not for untargeted or unmapped-source statements (L-07)", async () => {
  const row = [...ali];
  row[5] = "不计收支";
  const bill = await prepare("alipay", csv(row), source);
  const previewWithHeld = localPreview(bill, origin, space);
  expect(previewWithHeld.held).toBe(1);
  expect(previewWithHeld.upload_confirmation).toBeTruthy();
  expect(localPreview(await prepare("alipay", csv(ali))).upload_confirmation).toBeUndefined();
  expect(() => localPreview(bill, "https://ledger.example.com/path", space)).toThrow("站点");
  expect(() => localPreview(bill, origin, "../space")).toThrow("标识");
});

it("fixes the explicit source before approval and only uses a source-provided update time", async () => {
  const input = csv(ali);
  const noSource = await prepare("alipay", input, { channel_account_id: "channel_demo" });
  expect(localPreview(noSource, origin, space).upload_confirmation).toBeUndefined();
  expect(noSource.rows[0]?.source_account_id).toBeUndefined();
  const bill = await prepare("alipay", input, source);
  expect(bill.rows[0]?.source_account_id).toBe(source.source_account_id);
  expect(bill.rows[0]).not.toHaveProperty("source_updated_at");
  const extended = iconv.decode(input, "gb18030").replace('"备注",', '"备注","交易更新时间",') + '"2026-05-02 08:03:00",';
  const newer = await prepare("alipay", iconv.encode(extended, "gb18030"), source);
  expect(newer.rows[0]?.source_updated_at).toBe("2026-05-02T08:03:00+08:00");
  const original = localPreview(bill, origin, space);
  const alternate = await prepare("alipay", input, { source_account_id: "another" });
  expect(localPreview(alternate, origin, space).request_hash).not.toBe(original.request_hash);
  const send = vi.fn(async () => { throw Error("network"); });
  await expect(client(origin, space, "synthetic", send).upload(alternate, undefined, () => {}, original.upload_confirmation))
    .rejects.toThrow("确认");
  expect(send).not.toHaveBeenCalled();
});

it("only reports completion for a matching, fully processed replay and never sends a chunk", async () => {
  const bill = await prepare("alipay", csv(ali), source);
  const confirmation = localPreview(bill, origin, space, "original").upload_confirmation;
  const replay = (override: object) => {
    const api = client(origin, space, "synthetic", async (url, init) => {
      expect(new URL(String(url)).pathname).toBe("/api/imports/batches");
      expect(init?.method).toBe("POST");
      return Response.json({ ...JSON.parse(String(init?.body)), id: "original", status: "committed",
        row_count: 1, processed_count: 1, chunk_count: 1, ...override });
    });
    return api.upload(bill, "original", () => { throw Error("unexpected draft"); }, confirmation);
  };
  await expect(replay({})).resolves.toMatchObject({ status: "committed", id: "original" });
  for (const field of ["space_id", "id", "source_file_sha256", "filename", "source_platform", "source_layer"])
    await expect(replay({ [field]: "different" })).rejects.toThrow("不匹配");
  for (const override of [{ status: "unknown" }, { status: "committing" }, { status: "rolling_back" },
    { chunk_count: 0 }, { processed_count: 0 }, { row_count: 2, processed_count: 2 }])
    await expect(replay(override)).rejects.toThrow("无法确认");
  await expect(replay({ status: "rolled_back" })).rejects.toThrow("已撤销");
});
