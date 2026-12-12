// Isolated HTTPS loopback proxy -> packaged Node server. Only synthetic data.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID, createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { request } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { ali, csv } from "../statements/fixtures.ts";

assert.deepEqual(Object.keys(networkInterfaces()), ["lo"]);
process.umask(0o077);
const { chromium } = await import(process.env.PLAYWRIGHT_CORE || "playwright-core");
const { default: decode } = await import(process.env.JSQR || "jsqr");
const dir = mkdtempSync(join(tmpdir(), "auth-"));
const file = name => join(dir, name);
let browser, proxy, port, child, exited;
let phase;
function step(name) { phase = name; console.log(name); }

function otp(secret, delta = 0) {
  const bits = [...secret].map(c => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5,"0")).join("");
  const key = Buffer.from(bits.match(/.{8}/g).map(x => parseInt(x, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000) + delta));
  const mac = createHmac("sha1",key).update(counter).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1000000).padStart(6,"0");
}
async function stop() {
  if (!child) return;
  child.kill("SIGTERM");
  await exited;
  child = undefined;
}
try {
  step("Start loopback");
  execFileSync("openssl", ["req","-x509","-newkey","rsa:2048","-nodes","-days","1",
    "-subj","/CN=127.0.0.1","-out",file("cert"),"-keyout",file("key")], { stdio:"ignore" });
  proxy = createServer({ cert: readFileSync(file("cert")), key: readFileSync(file("key")) }, (req,res) => {
    req.pipe(request({ hostname:"127.0.0.1", port, path:req.url, method:req.method, headers:req.headers }, r => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    }).on("error", () => res.writeHead(502).end()));
  });
  proxy.listen(0,"127.0.0.1");
  await once(proxy,"listening");
  const origin = "https://127.0.0.1:" + proxy.address().port;
  const bootstrap = randomUUID(), password = randomUUID();
  const config = ["PUBLIC_ORIGIN="+origin, "JWT_SIGNING_SECRET="+randomUUID(), "TOTP_KEY="+randomUUID()];
  async function start() {
    writeFileSync(file("config"), [...config,"BOOTSTRAP_INVITE_CODE="+bootstrap].join("\n"));
    child = spawn(process.env.TEST_NODE || process.execPath, ["dist/server/main.mjs"], {
      cwd: process.env.RUNTIME || process.cwd(),
      env:{ LEDGER_DATA:dir, LEDGER_CONFIG:file("config"), LEDGER_LISTEN_PORT:"0" },
    });
    exited = once(child,"exit");
    const [line] = await Promise.race([once(child.stdout,"data"), exited]);
    port = Number(/port (\d+)/.exec(String(line))?.[1]);
    assert.ok(port);
  }
  await start();
  browser = await chromium.launch({ executablePath:"/usr/bin/chromium", args:["--disable-background-networking"] });
  const p = await browser.newPage({ ignoreHTTPSErrors:true, serviceWorkers:"block", viewport:{width:1280,height:900} });
  p.setDefaultTimeout(8500);
  await p.route("**/*", r => new URL(r.request().url()).origin === origin ? r.continue() : r.abort());
  const field = name => p.locator("[name="+name+"]");
  const click = name => p.getByRole("button",{name,exact:true}).click();
  const shot = async (name, target) => {
    if (!process.env.SHOTS) return;
    assert.equal(await target.locator("img,.recovery-code,input:not([type=file])").evaluateAll(
      nodes => nodes.some(n => n.tagName !== "INPUT" || n.value)),false);
    await target.screenshot({ path:join(process.env.SHOTS, name+".png") });
  };
  async function credentials() {
    await field("username").fill("demo-owner");
    await field("password").fill(password);
  }
  const imports = p.locator(".statement-upload");
  step("Homepage registration");
  await p.goto(origin);
  await p.getByRole("heading", { name:"首次注册管理员", exact:true }).waitFor();
  await field("confirmation").waitFor();
  await shot("01-setup",p.locator(".shell"));
  await credentials();
  await field("invite_code").fill(bootstrap);
  await field("confirmation").fill(password);
  await click("创建并进入账本");
  await imports.waitFor();
  const me = await p.request.get(origin + "/api/web/me");
  const profile = await me.json();
  assert.equal(profile.user.is_admin,true);
  assert.ok(profile.spaces.some(space => space.kind === "personal"));
  step("Password login");
  await click("退出登录");
  await field("username").waitFor();
  await shot("02-login",p.locator(".shell"));
  await credentials();
  await click("登录");
  await click("设置");
  const security = p.locator("section.panel").filter({has:p.getByRole("heading",{name:/两步验证 ·/})});
  await security.waitFor();
  await shot("03-settings", security);
  step("Bind via QR");
  await security.locator("[name=password]").fill(password);
  await click("开始绑定");
  const [rgba,w,h] = await p.locator("img[alt*=验证器]").evaluate(async img => {
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width=img.naturalWidth;
    canvas.height=img.naturalHeight;
    const ctx=canvas.getContext("2d");
    ctx.drawImage(img,0,0);
    return [[...ctx.getImageData(0,0,canvas.width,canvas.height).data],canvas.width,canvas.height];
  });
  const secret = new URL(decode(Uint8ClampedArray.from(rgba),w,h).data).searchParams.get("secret");
  await field("saved").check();
  const first = otp(secret);
  await p.getByLabel("6 位动态验证码").fill(first);
  await click("确认开启");
  await p.getByText("两步验证 · 已开启",{exact:true}).waitFor();
  await shot("04-enabled",security);
  await click("退出登录");
  step("Reject reused and invalid codes");
  await credentials();
  const wrong = ["000000","000001","000002","000003"].find(c => ![-1,0,1].some(i => otp(secret,i) === c));
  for (const code of [first, wrong]) {
    await field("code").fill(code);
    const request = p.waitForResponse(r => r.url().endsWith("/api/auth/login"));
    await click("登录");
    assert.equal((await request).status(),401);
  }
  step("Fresh code");
  while (otp(secret) === first) await new Promise(resolve => setTimeout(resolve,500));
  await field("code").fill(otp(secret));
  await click("登录");
  await imports.waitFor();
  await shot("05-import",p.locator("#content"));
  step("Upload file");
  const row = [...ali];
  row[7]="卡甲";
  const buffer = csv(row);
  await field("statement").setInputFiles({ name:"wallet.csv", mimeType:"text/csv", buffer });
  await click("读取文件");
  await p.getByLabel("来源账户别名").fill("demo_wallet");
  await click("预览映射");
  await imports.getByText(/支出 · 1\.20 元/).waitFor();
  const preview = imports.getByRole("heading",{name:new RegExp("\\bwallet\\.csv · " + buffer.length + " B$")});
  await preview.waitFor();
  assert.equal(await p.getByLabel("复用已有映射 JSON（可选）").isVisible(),false);
  await shot("05b-preview", preview.locator(".."));
  await click("确认上传原件和草稿");
  const link = p.getByRole("link",{name:"下载原件"});
  const detail = p.locator("section.panel").filter({ has:link });
  await link.waitFor();
  await detail.getByText(/草稿 · 总行/).waitFor();
  await detail.getByText(/1\.20 CNY ·/).waitFor();
  await p.locator(".ledger-row").getByText(/支付宝 · 草稿/).waitFor();
  await shot("06-review",detail);
  await click("确认提交");
  await detail.getByText(/已提交 · 总行/).waitFor();
  await shot("07-committed",detail);
  step("Restart and retrieve");
  await stop();
  await start();
  await p.reload();
  await click("导入审核");
  assert.equal(await p.getByLabel("批次编号").isVisible(),false);
  await click("wallet.csv");
  await detail.getByText(/已提交 · 总行/).waitFor();
  const original = p.waitForEvent("download");
  await link.click();
  assert.ok(readFileSync(await (await original).path()).equals(buffer));
  step("PASS");
} catch (err) {
  console.error("Failed",phase,err.name,err.stack?.split("\n").filter(s => s.includes("local-auth.browser.mjs:")).join(" "));
  process.exitCode=1;
} finally {
  await browser?.close();
  proxy?.close();
  await stop();
  rmSync(dir,{ recursive:true,force:true });
}
