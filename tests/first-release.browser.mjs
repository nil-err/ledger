// Run via tests/first-release.sh.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { timingSafeEqual, randomUUID } from "node:crypto";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import office from "officecrypto-tool";
import { build, createServer as vite } from "vite";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { ali, csv, wx, xlsx } from "../statements/fixtures.ts";

assert.deepEqual(Object.keys(networkInterfaces()), ["lo"]);
const { chromium } = await import(process.env.PLAYWRIGHT_CORE || "playwright-core");
const dir = mkdtempSync(join(tmpdir(), "release-"));
const file = name => join(dir, name);
let browser, mf, server, loader;
let phase = "setup";
function step(message) {
  phase = message;
  console.log(message);
}
try {
  const cert = file("ca.pem");
  execFileSync("openssl", ["req","-x509","-newkey","rsa:2048","-nodes","-days","1",
    "-subj","/CN=127.0.0.1","-addext","subjectAltName=IP:127.0.0.1","-out",cert,"-keyout",file("key")],
    { stdio: "ignore" });
  const bundle = await build({ logLevel: "silent", build: { write: false } });
  const assets = new Map(bundle.output.map(entry => ["/" + entry.fileName, entry]));
  loader = await vite({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true }, logLevel: "silent" });
  const load = path => loader.ssrLoadModule(path);
  const { createApp } = await load("/src/app.ts");
  const { applyMigrations } = await load("/src/platform/d1.ts");
  const { loadMigrationFilesFromDir } = await load("/tests/helpers/migrations-loader.ts");
  Object.assign(crypto.subtle, { timingSafeEqual: (a,b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b)) });
  mf = new Miniflare({ ...convertV4MiniflareOptions({ modules: true, cf: false, d1Databases: ["DB"], r2Buckets: ["IMPORT_ORIGINALS"],
    compatibilityDate: "2026-12-01", script: "export default {fetch(){return Response.error()}}" }),
    cf: false, telemetry: { enabled: false }, resourcePersistencePath: file("db") });
  const IMPORT_ORIGINALS = await mf.getR2Bucket("IMPORT_ORIGINALS");
  const DB = await mf.getD1Database("DB");
  assert.equal((await applyMigrations(DB, await loadMigrationFilesFromDir("migrations"))).applied.length, 18);
  const app = createApp();
  const accountPassword = randomUUID();
  const secret = randomUUID();
  let origin;
  const requests = [];
  let dropCreateReply = false;
  server = createServer({ cert: readFileSync(cert), key: readFileSync(file("key")) }, async (req,res) => {
    const url = new URL(req.url, origin);
    if (url.origin !== origin) return res.writeHead(400).end();
    const asset = assets.get(url.pathname === "/" ? "/index.html" : url.pathname);
    if (asset) {
      const mime = asset.fileName.endsWith(".js") ? "text/javascript" :
        asset.fileName.endsWith(".css") ? "text/css" : "text/html";
      return res.writeHead(200, { "Content-Type": mime + "; charset=utf-8" }).end(asset.code ?? asset.source);
    }
    const chunks = [];
    for await (const data of req) chunks.push(data);
    const response = await app.fetch(new Request(url, { method: req.method, headers: req.headers,
      body: chunks.length ? Buffer.concat(chunks) : undefined }), { DB, IMPORT_ORIGINALS, PUBLIC_ORIGIN: origin, BOOTSTRAP_INVITE_CODE: secret });
    requests.push([req.method, url.pathname, response.status]);
    if (dropCreateReply && req.method === "POST" && url.pathname.endsWith("/import-batches")) {
      dropCreateReply = false;
      return res.writeHead(503).end();
    }
    res.writeHead(response.status, { ...Object.fromEntries(response.headers), "set-cookie": response.headers.getSetCookie() });
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = "https://127.0.0.1:" + server.address().port;
  browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--disable-background-networking"] });
  const button = (p,name) => p.getByRole("button", { name, exact: true });
  async function login(subject, invite) {
    const page = await browser.newPage({ ignoreHTTPSErrors: true, serviceWorkers: "block" });
    page.setDefaultTimeout(5000);
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === origin) return route.continue();
      return route.abort();
    });
    await page.goto(origin);
    if (invite) {
      await button(page, "使用邀请码注册").click();
    }
    await page.locator("[name=invite_code]").fill(invite ?? secret);
    await page.locator("[name=username]").fill(subject);
    await page.locator("[name=password]").fill(accountPassword);
    await page.locator("[name=confirmation]").fill(accountPassword);
    await button(page, invite ? "注册并登录" : "创建并进入账本").click();
    await button(page,"设置").click();
    await page.locator("[name=scope_mode]").waitFor();
    return page;
  }
  step("Web bootstrap + account + invite");
  const p = await login("demo-owner");
  const click = name => button(p,name).click();
  const field = name => p.locator("[name=" + name + "]");
  const account = p.locator("form").filter({ has: field("account_kind") });
  async function addAccount(name, kind) {
    await account.locator("[name=name]").fill(name);
    await account.locator("[name=funding_subtype]").selectOption(kind);
    await click("新增账户");
    const row = p.getByRole("listitem").filter({ has: p.getByText(name, { exact: true }) });
    const id = await row.getByLabel("账户 ID").inputValue();
    assert.ok(id);
    await button(row, "复制账户 ID").click();
    await p.getByText("账户 ID 已复制。", { exact: true }).waitFor();
    assert.equal(await p.evaluate(() => navigator.clipboard.readText()), id);
    return id;
  }
  await p.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const card = await addAccount("示例卡","debit_card");
  const cash = await addAccount("示例现金","cash");
  assert.notEqual(card,cash);
  await p.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true }));
  const cashRow = p.getByRole("listitem").filter({ has: p.getByText("示例现金", { exact:true }) });
  await button(cashRow,"复制账户 ID").click();
  await p.getByText("已选中账户 ID，请手动复制。").waitFor();
  assert.ok(await cashRow.getByLabel("账户 ID").evaluate(el =>
    el.selectionStart === 0 && el.selectionEnd === el.value.length));
  await p.evaluate(() => { delete navigator.clipboard; });
  const selectedSpace = async page => page.evaluate(async () => (await (await fetch("/api/web/me")).json()).default_space_id);
  const space = await selectedSpace(p);
  assert.ok(space && card);
  await click("生成邀请码");
  const other = await login("demo-guest", await field("new_code").inputValue());
  assert.notEqual(await selectedSpace(other), space);
  const base = "/api/spaces/" + space;
  const monthly = base + "/monthly/2026-05";
  const read = (page,path) => page.evaluate(async path => {
    const r = await fetch(path);
    return { status: r.status, data: await r.json() };
  },path);
  const preview = async () => p.evaluate(async path => {
    const me = await (await fetch("/api/web/me")).json();
    return (await (await fetch(path + "/preview", { method: "POST", body: "{}",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": me.csrf_token } })).json()).after;
  },monthly);
  const row = [...ali];
  row[7] = "卡甲";
  const detail = p.locator("section.panel").filter({ has: p.getByRole("link",{ name:"下载原件" }) });
  const submit = "确认上传原件和草稿";
  const label = name => p.getByLabel(name,{exact:true});
  async function selectFile(name, buffer, source, password, config) {
    await click("导入审核");
    await label("账单类型").selectOption(source ? "wallet" : "bank");
    await label("账单文件").setInputFiles({name, mimeType:"application/octet-stream",buffer});
    if (config) {
      const mapping = label("复用已有映射 JSON（可选）");
      assert.equal(await mapping.isVisible(),false);
      await p.getByText("高级：复用已有映射 JSON（可选）",{exact:true}).click();
      assert.equal(await mapping.isVisible(),true);
      await mapping.setInputFiles({
        name:"map.json", mimeType:"application/json", buffer:Buffer.from(JSON.stringify(config)),
      });
    }
    if (password) await label("工作簿密码（可选）").fill(password);
    await click("读取文件");
    if (source && !config) await label("来源账户别名").fill(source);
    assert.equal(await label("工作簿密码（可选）").inputValue(),"");
  }
  async function upload(buffer, lost = false, previewHeading) {
    const before = requests.length;
    await click("预览映射");
    await button(p,submit).waitFor();
    assert.equal(requests.length,before);
    if (previewHeading) await p.getByRole("heading", { name: previewHeading }).waitFor();
    if (await label("账单类型").inputValue() === "bank") {
      await p.getByText(/差额 0\.00 元/).waitFor();
    }
    if (lost) {
      dropCreateReply = true;
      await click(submit);
      await p.getByText(/请核验批次/).waitFor();
      assert.equal(dropCreateReply,false);
    }
    await click(submit);
    await p.getByText(/草稿已上传|原批次已提交/).waitFor();
    await detail.getByRole("link").waitFor();
    const path = await detail.getByRole("link").getAttribute("href");
    const response = await p.request.get(origin + path);
    assert.equal(response.status(),200);
    assert.ok((await response.body()).equals(buffer));
    assert.equal((await other.request.get(origin + path)).status(),403);
    const id = path.split("/").at(-2);
    return (await read(p,base + "/import-batches/" + id)).data;
  }
  async function lookup(page, id) {
    const summary = page.getByText("按批次编号查找（高级）", { exact: true });
    if (!await summary.locator("..").evaluate(el => el.open)) {
      await summary.click();
    }
    await page.getByLabel("批次编号").fill(id);
    await button(page,"查看批次").click();
  }
  async function commit(batch) {
    await detail.getByRole("heading", { name: batch.filename, exact: true }).waitFor();
    await detail.getByText(/草稿 · 总行/).waitFor();
    await detail.getByText(batch.row_count ? /\d+\.\d{2} CNY ·/ : "暂无符合筛选的账单行。").first().waitFor();
    await button(detail,"确认提交").click();
    await detail.getByText(/已提交 · 总行/).waitFor();
    await button(detail,"确认提交").waitFor({state:"detached"});
  }
  step("Alipay browser preview and interrupted draft");
  await selectFile("wallet.csv",csv(row),"demo_wallet");
  const draft = await upload(csv(row),true);
  assert.equal(draft.status,"draft");
  assert.equal((await preview()).total_net_expense_base_cents,0);
  assert.equal(await p.locator(".ledger-row").count(),1);
  step("Web commit");
  await commit(draft);
  assert.equal((await preview()).total_net_expense_base_cents,120);
  async function month(value) {
    await click("月度对账");
    await field("month").fill(value);
  }
  async function confirm(version,pending) {
    step("Web May evidence v" + version);
    await click("＋ alipay · 付款方钱包 · demo_wallet · CNY");
    await click("＋ 储蓄卡 · " + card + " · CNY");
    for (const [kind,values] of Object.entries({
      sources: { count:1, amount_cents:120, reference:"demo-wallet" },
      statements: { opening_cents:1000, debit_cents:120, credit_cents:0, closing_cents:880, reference:"demo-bank" }
    })) {
      for (const [name,value] of Object.entries(values))
        await p.locator("fieldset[name=" + kind + "] [name=" + name + "]").fill(String(value));
    }
    const response = p.waitForResponse(r => r.url().endsWith(monthly + "/preview"));
    await click("预览差异");
    const { after } = await (await response).json();
    assert.equal(after.total_net_expense_base_cents,120);
    assert.equal(after.pending,pending);
    assert.equal(after.wallet_covered,true);
    assert.equal(after.bank_balanced,!pending);
    await field("approve").check();
    await click("确认并保存 v" + version);
    await p.getByRole("heading",{name:new RegExp("^已确认 v" + version + " ·")}).waitFor();
    const saved = (await read(p,monthly + "?version=" + version)).data;
    assert.deepEqual(saved.report,after);
    return saved;
  }
  await month("2026-05");
  const first = await confirm(1,true);
  step("Web review missing account");
  await click("查看本月待核");
  await p.locator(".review-center label").filter({hasText:"demo_wallet"}).locator("input").check();
  await p.getByLabel("补齐至").selectOption(cash);
  await click("预览差异");
  assert.equal((await preview()).pending,true);
  await click("确认 1 笔");
  await p.getByText("已保存，可在我的处理记录中查看。").waitFor();
  step("Correct funding account from personal history");
  assert.equal((await preview()).balances[0].debit_cents,0);
  await p.getByText("我的账户建议与处理记录",{exact:true}).click();
  await p.getByLabel("新资金账户").selectOption(card);
  p.once("dialog", d => d.message().includes("示例现金 更正到 示例卡") ? d.accept() : d.dismiss());
  const correction = p.waitForResponse(r => r.url().endsWith("/review-queue/confirm"));
  await click("更正账户");
  assert.equal((await correction).status(),200);
  await p.getByText("已保存，可在我的处理记录中查看。").waitFor();
  assert.equal((await preview()).balances[0].debit_cents,120);
  await click("查看月度差异");
  await p.getByText("较 v1 净支出变化 0 分 CNY").waitFor();
  const second = await confirm(2,false);
  step("Web history v1/v2");
  await click("刷新历史版本");
  for (const version of [1,2]) {
    await click("查看 v" + version);
    const snapshot = p.getByRole("heading",{name:"2026-05 · 已确认 v" + version + "（只读）"}).locator("..");
    await snapshot.getByText(version === 1 ? "有待核" : "无待核",{exact:true}).waitFor();
  }
  step("Retry committed export");
  await selectFile("wallet.csv",csv(row),"demo_wallet");
  const completed = await upload(csv(row));
  assert.equal(completed.id,draft.id);
  assert.equal(completed.status,"committed");
  assert.equal(await p.getByLabel("批次编号").isVisible(),false);
  await click("wallet.csv");
  await detail.getByText(/已提交 · 总行/).waitFor();
  await p.locator(".ledger-row").getByText(/支付宝 · 已提交/).waitFor();
  assert.equal(await p.locator(".ledger-row").count(),1);
  assert.ok(!(await p.locator(".ledger-row").innerText()).includes(draft.id));
  await lookup(p,"missing");
  await p.getByText(/当前空间未找到此批次/).waitFor();
  assert.equal(await p.getByText(/已提交 · 总行/).count(),1); // list only
  assert.equal((await preview()).total_net_expense_base_cents,120);
  await button(other,"导入审核").click();
  await lookup(other,draft.id);
  await other.getByText(/当前空间未找到此批次/).waitFor();
  assert.equal(await button(other,"确认提交").count(),0);
  step("Replay identical event from a separate export");
  const repeat = Buffer.concat([Buffer.from("demo "),csv(row)]);
  await selectFile("wallet.csv",repeat,"demo_wallet",undefined,{source_account_id:"demo_wallet"});
  const duplicate = await upload(repeat);
  assert.equal(duplicate.row_count,0);
  await commit(duplicate);
  assert.equal((await preview()).total_net_expense_base_cents,120);
  step("Bank CSV mapping and Web commit");
  const bank = Buffer.from("日,户,借,贷,余,号,类\n2026-06-02,A,2.00,,6.80,DEMO,购\n");
  await selectFile("bank.csv",bank);
  await label("银行名称").fill("bank_demo");
  await label("账期").fill("2026-06");
  for (const [name,value] of Object.entries({ 日期:"日",账户:"户",借方:"借",贷方:"贷",余额:"余",流水号:"号",交易类型:"类" }))
    await label(name + "列").selectOption(value);
  await label("来源账户别名").fill("demo_bank");
  await label("对应银行卡").selectOption({label:"示例卡（CNY）"});
  await label("期初（元）").fill("8.80");
  await label("期末（元）").fill("6.80");
  await label("交易类型 · 购").selectOption("expense");
  const bankDraft = await upload(bank);
  await p.locator(".ledger-row").getByText(/bank_demo · 草稿/).waitFor();
  assert.equal(bankDraft.row_count,1);
  await commit(bankDraft);
  await month("2026-06");
  await p.getByText("CNY · 净支出 200 分 · 收入 0 分",{exact:true}).waitFor();
  step("Encrypted WeChat XLSX and Web commit");
  const wechat = [...wx];
  wechat[0] = "46204.5"; // 2026-07-01
  wechat[1] = "商户消费";
  wechat[6] = "零钱";
  wechat[7] = "支付成功";
  wechat[9] = "demo_other_order";
  const password = randomUUID();
  const encrypted = office.encrypt(xlsx(wechat), {password});
  let leaked = false;
  p.on("request",req => { if (req.postDataBuffer()?.includes(password) || req.url().includes(password)) leaked = true; });
  await selectFile("wechat.xlsx",encrypted,"demo_wx",password);
  await label("资金账户 · 零钱").selectOption({label:"示例现金（CNY）"});
  const wxDraft = await upload(encrypted, false, /wechat\.xlsx · \d+\.\d KB$/);
  assert.equal(leaked,false);
  await p.locator(".ledger-row").getByText(/微信 · 草稿/).waitFor();
  await commit(wxDraft);
  await month("2026-07");
  await p.getByText("CNY · 净支出 325 分 · 收入 0 分",{exact:true}).waitFor();
  step("Cross-month refund via Alipay CSV and Web review");
  const refund = [...row];
  refund[0] = "2026-08-02 12:00:00";
  refund[1] = "退款";
  refund[5] = "不计收支";
  refund[6] = "0.40";
  refund[8] = "退款成功";
  refund[9] = "demo_unknown_2";
  refund[10] = "demo_missing";
  await selectFile("wallet.csv",csv(refund),"demo_wallet");
  await label("资金账户 · 卡甲").selectOption({label:"示例卡（CNY）"});
  const refundDraft = await upload(csv(refund));
  await commit(refundDraft);
  await month("2026-08");
  const net = cents => p.getByRole("heading",{name:/实时预览/}).locator("..").getByText("CNY · 净支出 " + cents + " 分 · 收入 0 分",{exact:true}).waitFor();
  await net(-40);
  await click("查看本月待核");
  const recent = p.getByLabel("近期消费明细");
  const option = recent.locator("option").filter({hasText:"2026-05-01"});
  await recent.selectOption(await option.getAttribute("value"));
  p.once("dialog", d => d.message().includes("关联至 2026-05-01") ? d.accept() : d.dismiss());
  await click("回挂原单");
  await p.getByText("退款已回挂原单。").waitFor();
  await click("查看月度差异");
  await net(0);
  await field("month").fill("2026-05");
  await net(80);
  await p.getByText("较 v2 净支出变化 -40 分 CNY").waitFor();
  await click("查看本月待核");
  await p.getByText("我的账户建议与处理记录",{exact:true}).click();
  p.once("dialog", d => d.message().includes("恢复按退款日冲减") ? d.accept() : d.dismiss());
  await click("解除关联并重新待核");
  await p.getByText("已保存，可在我的处理记录中查看。").waitFor();
  await click("查看月度差异");
  await net(120);
  await field("month").fill("2026-08");
  await net(-40);
  step("History preserved and second user isolated");
  assert.deepEqual((await read(p,monthly + "?version=1")).data,first);
  assert.deepEqual((await read(p,monthly + "?version=2")).data,second);
  for (const path of [monthly + "?version=1",base + "/review-queue",base + "/import-batches/" + draft.id])
    assert.equal((await read(other,path)).status,403);
  const denied = await other.evaluate(async path => {
    const me = await (await fetch("/api/web/me")).json();
    return (await fetch(path, {method:"POST",body:"{}",
      headers:{"Content-Type":"application/json","X-CSRF-Token":me.csrf_token}})).status;
  },base + "/import-batches/" + draft.id + "/commit");
  assert.equal(denied,403);
  assert.deepEqual((await DB.prepare("PRAGMA foreign_key_check").all()).results,[]);
  step("Sign out, sign back in and read May history");
  await click("退出登录");
  await field("username").fill("demo-owner");
  await field("password").fill(accountPassword);
  await click("登录");
  await click("设置");
  assert.equal(await selectedSpace(p),space);
  assert.deepEqual((await read(p,monthly + "?version=2")).data,second);
  step("PASS");
} catch (e) {
  console.error("Failure during",phase,e.name, e.stack?.split("\n").filter(s => s.includes("first-release.browser.mjs")).join(" "));
  process.exitCode = 1;
} finally {
  await browser?.close();
  server?.close();
  await mf?.dispose();
  await loader?.close();
  rmSync(dir,{ recursive:true, force:true });
}
