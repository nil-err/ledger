// Run via tests/first-release.sh. Only the external OAuth provider is substituted.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { timingSafeEqual, randomUUID } from "node:crypto";
import { writeFileSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { build, createServer as vite } from "vite";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { ali, csv, wx, xlsx } from "../cli/fixtures.ts";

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
  const { FakeExternalOAuth } = await load("/tests/helpers/fake-external-oauth.ts");
  Object.assign(crypto.subtle, { timingSafeEqual: (a,b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b)) });
  mf = new Miniflare({ ...convertV4MiniflareOptions({ modules: true, cf: false, d1Databases: ["DB"],
    compatibilityDate: "2026-12-01", script: "export default {fetch(){return Response.error()}}" }),
    cf: false, telemetry: { enabled: false }, resourcePersistencePath: file("db") });
  const DB = await mf.getD1Database("DB");
  assert.equal((await applyMigrations(DB, await loadMigrationFilesFromDir("migrations"))).applied.length, 16);
  const idp = new FakeExternalOAuth();
  const app = createApp({ externalOAuth: idp });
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
      body: chunks.length ? Buffer.concat(chunks) : undefined }), { DB, PUBLIC_ORIGIN: origin, BOOTSTRAP_SECRET: secret });
    requests.push([req.method, url.pathname, response.status]);
    if (dropCreateReply && req.method === "POST" && url.pathname === "/api/imports/batches") {
      dropCreateReply = false;
      return res.destroy();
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
      if (url.origin !== "https://idp.example.com") return route.abort();
      return route.fulfill({ status: 302, headers: { Location: idp.authorize(url.href, subject).href } });
    });
    await page.goto(origin);
    await page.locator(invite ? "[name=invite_code]" : "[name=secret]").fill(invite || secret);
    await button(page, invite ? "继续登录" : "初始化并登录").click();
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
  async function selectedSpace(page) {
    await page.locator("[name=scope_mode]").selectOption("draft");
    const label = await page.locator("label").filter({ has: page.locator("[name=request_hash]") }).textContent();
    return label.match(/空间 ([\w-]+) ·/)[1];
  }
  const space = await selectedSpace(p);
  await p.getByText("空间 " + space + " · 填入本次预览").waitFor();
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
  writeFileSync(file("wallet.csv"), csv(row));
  writeFileSync(file("map.json"), JSON.stringify({ source_account_id: "demo_wallet" }));
  const wallet = [file("wallet.csv"), "--map", file("map.json"), "--origin", origin, "--space", space];
  async function cli(args, pat, bank = false) {
    const { stdout } = await promisify(execFile)(process.execPath, [bank ? "cli/bank/import.ts" : "cli/import.ts", ...args],
      { env: { NODE_EXTRA_CA_CERTS: cert, ...(pat ? { LEDGER_DRAFT_PAT: pat } : {}) } });
    return JSON.parse(bank ? stdout : stdout.trim().split("\n").at(-1));
  }
  async function grant(plan) {
    assert.ok(plan.request_hash && plan.upload_confirmation);
    await click("设置");
    await field("scope_mode").selectOption("draft");
    await p.locator("form").filter({ has: field("scope_mode") }).locator("[name=name]").fill("demo");
    await field("request_hash").fill(plan.request_hash);
    await click("创建令牌");
    return field("new_pat").inputValue();
  }
  async function lookup(page, id) {
    await page.getByLabel("批次 ID").fill(id);
    await button(page,"查看批次").click();
    return page.locator("section.panel").filter({ has: page.getByRole("heading", { level: 3 }) })
      .filter({ hasNotText: "导入批次" }).filter({ hasText: id });
  }
  async function commit(batch) {
    await click("导入审核");
    const detail = await lookup(p, batch.id);
    await detail.getByText(/草稿 · 总行/).waitFor();
    await detail.getByText(batch.row_count ? /分 CNY ·/ : "暂无符合筛选的账单行。").first().waitFor();
    await button(detail,"确认提交").click();
    await detail.getByText(/已提交 · 总行/).waitFor();
    await button(detail,"确认提交").waitFor({state:"detached"});
  }
  step("Alipay offline preview + Web grant + CLI draft");
  const initialRequests = requests.length;
  const plan = await cli(["preview",...wallet]);
  assert.equal(requests.length,initialRequests);
  assert.equal(plan.total,1);
  assert.equal(plan.held,0);
  const pat = await grant(plan);
  const upload = ["upload",...wallet,"--confirm",plan.upload_confirmation];
  const draft = await cli(upload,pat);
  assert.equal(draft.status,"draft");
  assert.equal((await preview()).total_net_expense_base_cents,0);
  assert.equal((await cli(upload,pat)).id,draft.id);
  const isolated = await browser.newContext({ ignoreHTTPSErrors:true });
  const forbidden = await isolated.request.post(origin + "/api/imports/batches/" + draft.id + "/commit", {
    headers: { Authorization: "Bearer " + pat }, data: { space_id: space }
  });
  assert.equal(forbidden.status(),403);
  await isolated.close();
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
  step("Retry committed export with original CLI command");
  const creates = () => requests.filter(([method,path]) => method === "POST" && path === "/api/imports/batches");
  const attempts = creates().length;
  const beforeRetry = requests.length;
  const completed = await cli(upload,pat);
  assert.equal(completed.id,draft.id);
  assert.equal(completed.status,"committed");
  assert.match(completed.message,/已提交/);
  assert.deepEqual(requests.slice(beforeRetry), [["POST","/api/imports/batches",201]]);
  assert.equal(creates().length,attempts + 1);
  assert.equal(creates().at(-1)[2],201);
  dropCreateReply = true;
  await assert.rejects(cli(upload,pat), /无法确认上传结果.*导入审核/);
  assert.equal(dropCreateReply,false);
  const replacement = await grant(plan);
  await assert.rejects(cli(upload,replacement), /HTTP 409.*导入审核/);
  assert.equal(creates().length,attempts + 3);
  assert.equal(creates().at(-1)[2],409);
  await click("导入审核");
  await (await lookup(p,draft.id)).getByText(/已提交 · 总行/).waitFor();
  assert.equal(await p.locator(".ledger-row").count(),1);
  await lookup(p,"missing");
  await p.getByText(/当前空间未找到此批次/).waitFor();
  assert.equal(await p.getByText(/已提交 · 总行/).count(),1); // list only
  assert.equal((await preview()).total_net_expense_base_cents,120);
  await button(other,"导入审核").click();
  await lookup(other,draft.id);
  await other.getByText(/当前空间未找到此批次/).waitFor();
  assert.equal(await button(other,"确认提交").count(),0);
  step("Replay identical event from a separate export");
  writeFileSync(file("wallet.csv"),Buffer.concat([Buffer.from("demo "),csv(row)]));
  const again = await cli(["preview",...wallet]);
  assert.notEqual(again.request_hash,plan.request_hash);
  const replay = ["upload",...wallet,"--confirm",again.upload_confirmation];
  await assert.rejects(cli(replay,pat), /HTTP 409/);
  assert.equal(creates().at(-1)[2],409);
  const duplicate = await cli(replay,await grant(again));
  assert.equal(duplicate.row_count,0);
  await commit(duplicate);
  assert.equal((await preview()).total_net_expense_base_cents,120);
  step("Bank local preview + separate Web grant + CLI draft + Web commit");
  writeFileSync(file("bank.csv"),"日,户,借,贷,余,号,类\n2026-06-02,A,2.00,,6.80,DEMO,购\n");
  writeFileSync(file("bank.json"),JSON.stringify({
    space_id:space, source_platform:"bank_demo", month:"2026-06", currency:"CNY",
    columns:{ date:"日",account:"户",debit:"借",credit:"贷",balance:"余",reference:"号",event:"类" },
    events:{"购":"expense"},accounts:{ A:{ source_account_id:"demo_bank",funding_account_id:card,
      kind:"deposit", debit:"out", opening_cents:880,closing_cents:680 } }
  }));
  const bank = [file("bank.csv"),file("bank.json")];
  const local = await cli(["preview",...bank],null,true);
  assert.ok(local.confirmation);
  const bankPlan = await cli(["upload-preview",...bank,origin],null,true);
  const bankPat = await grant(bankPlan);
  const bankUpload = ["upload",...bank,origin,bankPlan.upload_confirmation];
  const bankDraft = await cli(bankUpload,bankPat,true);
  assert.equal(bankDraft.row_count,1);
  await commit(bankDraft);
  assert.equal((await cli(bankUpload,bankPat,true)).status,"committed");
  await month("2026-06");
  await p.getByText("CNY · 净支出 200 分 · 收入 0 分",{exact:true}).waitFor();
  step("WeChat XLSX + separate Web grant + CLI draft + Web commit");
  const wechat = [...wx];
  wechat[0] = "46204.5"; // 2026-07-01
  wechat[1] = "商户消费";
  wechat[6] = "零钱";
  wechat[7] = "支付成功";
  wechat[9] = "demo_other_order";
  writeFileSync(file("wechat.xlsx"),xlsx(wechat));
  writeFileSync(file("wx.json"),JSON.stringify({source_account_id:"demo_wx", accounts:{"零钱":cash}}));
  const args = [file("wechat.xlsx"),"--map",file("wx.json"),"--origin",origin,"--space",space];
  const wxPlan = await cli(["preview",...args]);
  assert.equal(wxPlan.total,1);
  const wxDraft = await cli(["upload",...args,"--confirm",wxPlan.upload_confirmation],await grant(wxPlan));
  await commit(wxDraft);
  await month("2026-07");
  await p.getByText("CNY · 净支出 325 分 · 收入 0 分",{exact:true}).waitFor();
  step("Cross-month refund via Alipay CLI and Web review");
  const refund = [...row];
  refund[0] = "2026-08-02 12:00:00";
  refund[1] = "退款";
  refund[5] = "不计收支";
  refund[6] = "0.40";
  refund[8] = "退款成功";
  refund[9] = "demo_unknown_2";
  refund[10] = "demo_missing";
  writeFileSync(file("wallet.csv"), csv(refund));
  writeFileSync(file("map.json"), JSON.stringify({ source_account_id:"demo_wallet", accounts:{"卡甲":card} }));
  const refundPlan = await cli(["preview",...wallet]);
  const refundDraft = await cli(["upload",...wallet,"--confirm",refundPlan.upload_confirmation],await grant(refundPlan));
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
  await click("继续登录");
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
