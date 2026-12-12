# 浏览器端到端联测

## 复跑

在候选树根目录按 [安装说明](first-run.md) 准备好离线依赖。实测 Linux、Node 24.23.0、pnpm 12.26.0、系统 Chromium 156、playwright-core 1.64.1。需要 OpenSSL、ip、支持 unshare -Ucn --keep-caps 的用户及网络命名空间。playwright-core 是额外测试工具，不随本项目安装。可直接解析该包时执行 `sh tests/first-release.sh`。本次复用本机已有的模块，命令如下。

```sh
export COREPACK_ENABLE_NETWORK=0 CLOUDFLARE_CF_FETCH_ENABLED=false WRANGLER_SEND_METRICS=false
pnpm install --offline --frozen-lockfile --ignore-scripts
set -- "$HOME"/.local/share/pnpm/store/v11/links/@/playwright-core/1.64.1/*/node_modules/playwright-core/index.mjs
test "$#" -eq 1 && test -f "$1" && PLAYWRIGHT_CORE="$1" sh tests/first-release.sh
```

末行应为 `PASS`。脚本在仅有回环网卡的网络命名空间中使用临时 HTTPS、Chromium、内存构建的 Web、真实应用路由、Miniflare D1 与 R2。仅模拟建批成功后的异常回执。账单、身份、密码及账户均为合成输入。

## 验证路径

- 空库应用 18 个迁移，管理员首启、建卡和现金账户、签发邀请，第二用户登录，验证空间隔离。
- 支付宝 CSV 在网页预览，模拟建批回执丢失后重试。仅有一个批次，草稿净支出 0 分，自动打开后人工点击确认，净支出 120 分。
- 5 月月核先补现金账户再更正为储蓄卡，核验两版历史、余额与待核状态。精确重试定位已提交批次，修改说明行、复用本地 JSON 映射后重导新增 0 行。
- 6 月银行 CSV 在网页映射列、选择银行卡、提供期初 8.80 元和期末 6.80 元，提交后净支出 200 分。7 月加密微信 XLSX 本地解密并选择现金账户，提交后净支出 325 分。检查输入框已清空，请求正文及 URL 不含合成密码。
- 8 月支付宝退款 40 分，在待核页面关联 5 月原单并解除，验证两月净支出、旧快照不变、退出后重新登录仍可查历史。
- 每次上传后从自动打开的详情下载原件，逐字节与合成输入比对。另一用户下载返回 403。跨空间查询、提交也被拒绝。

未涉及真实用户、生产数据、真实银行导出、云端部署、远端恢复或大批并发。离线升级和停机副本恢复另见[安装演练](first-run.md)。

## 自托管浏览器验证

另用 Chromium 156、playwright-core 1.66.0 和 jsqr 1.4.0 测试打包后的 Node.js 服务。先执行 `pnpm build:selfhost`，将 `PLAYWRIGHT_CORE` 和 `JSQR` 分别指向测试工具的模块入口绝对路径。运行时只使用回环 HTTPS 和临时合成库。测试从页面二维码在内存中读取种子，等待真实时间步更新，验证错误码、已用码、登录、导入、提交导入、保留首次注册邀请码配置重启及按文件名下载并逐字节验证原件。

```sh
unshare -Ucn --keep-caps sh -ec '
  ip link set lo up
  exec env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:?}" PLAYWRIGHT_CORE="$PLAYWRIGHT_CORE" JSQR="$JSQR" node tests/local-auth.browser.mjs
'
```

设置私有、短路径的 `TMPDIR`。可选 `TEST_NODE` 为目标 Node 可执行路径，`RUNTIME` 为仅含 dist 和 migrations 的目录。测试不保存二维码、密钥或验证码。
