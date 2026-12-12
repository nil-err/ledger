# 从空库到第一份月报

## 先体验合成账本

准备干净的 Git 工作区或新解压的源码包、Node.js 24.2+、pnpm 12.26.0 和对应平台的依赖缓存。离线机器需预先备好 pnpm 本体、锁文件中的包、供 minimumReleaseAge 校验的 pnpm 元数据缓存及 esbuild、workerd 原生依赖。首次联网安装可在允许联网的环境使用 `pnpm install --frozen-lockfile`。下列命令在仓库根目录运行。

```sh
export COREPACK_ENABLE_NETWORK=0 CLOUDFLARE_CF_FETCH_ENABLED=false WRANGLER_SEND_METRICS=false
pnpm install --offline --frozen-lockfile
pnpm demo
```

演练先检查公开模板和文件名。Git 工作区检查索引及未忽略文件。无 `.git` 的源码包递归检查除根目录 `node_modules/` 外的文件名，包括通常被忽略的文件。请在放入私有配置前运行。随后构建 Web 到 `dist/client`，再通过应用接口操作本地 Miniflare D1。它用模拟登录提供方和进程内请求，关闭 Miniflare 的 cf 元数据与遥测，只需本机回环。无需配置 Wrangler、密码或账单。每次使用新的临时目录，正常结束后清理。不会启动可登录的浏览器站点。

| 步骤 | 应看到的结果 |
| --- | --- |
| 空库安装 | 按序应用 16 个迁移（0001–0014、0019、0020），外键检查无异常 |
| 独立升级 | 在 0011 创建管理员、个人空间和储蓄卡，升级到当前版本，重跑没有新迁移 |
| CLI 导入 | 内存生成 2026 年 5 月支付宝合成账单，预览 1 笔，专用令牌上传草稿，净支出仍为 0 分 |
| 独立审核 | 草稿令牌提交返回 403，另一令牌确认批次，净支出 120 分，钱包和银行均缺凭证 |
| 月度对账 | 钱包 1 笔共 120 分，储蓄卡期初 1000 分、流出 120 分、流入 0 分、期末 880 分，会话混用草稿令牌返回 403，单用 Web 会话与 CSRF 令牌确认第 1 版 |
| 停机恢复 | 关闭本地 D1，复制到新目录，重开后核对外键、迁移、历史快照、确认摘要及实时重算 |

Web「设置」选目标空间，在「账户字典」点「复制账户 ID」填写资金账户或支付渠道映射。来源标识 `source_account_id` 单独指定。在个人访问令牌区域选「仅上传本批草稿」可看到空间 ID。上传后，在同一空间的「导入审核」粘贴 CLI 返回的批次 `id`，点「查看批次」，核对后手动提交。原样重试若返回 `committed`，无需再提交。回执不明确时先查原批次。

演练中的授权和确认只适用于固定合成样例。真实账单请按 [CLI 手册](../cli/README.md) 先离线预览，核实站点、空间、账户映射和暂缓行。上传会发送原始行字段，用绑定请求摘要的 `imports:draft` PAT 上传，分开授权审核。提交前可撤销草稿，提交后不能用 rollback 反向冲账。在 Web「月度对账」选空间与账月，按[月核说明](monthly.md)录入独立凭证、检查差额及待核记录，人工确认后回查版本。确认本身不代表核平。

[银行 CSV](../cli/bank/README.md) 使用单独的 `upload-preview` 和 `upload` 命令，提交在 Web「导入审核」完成。可从月报进入[待核交易处理中心](review-center.md)，处理后重新录入凭证再确认。跨月退款分别检查原单月和到账月。可选的[单日只读接口](monthly.md#可选的单日只读接口)默认关闭，启用后需单独签发授权。演练不启用该接口。

## 安装 Workers、D1 和 Web

1. 部署检查需要 Git 工作区，请从 Git 检出相同版本。在目标账号准备独立 D1。复制 `wrangler.example.jsonc` 为忽略的 `wrangler.jsonc`，替换 Worker 名称、D1 名称和 ID。保留 DB、ASSETS、迁移目录和 Worker 优先路由。设置精确的 HTTPS `PUBLIC_ORIGIN`，不加尾斜杠。
2. 开启至少一个登录提供方，例如将 `OAUTH_GITHUB_ENABLED` 设为字符串 `"true"`。注册 `https://ledger.example.com/oauth/external/github/callback`，替换域名，Google 改用 `/oauth/external/google/callback`。按 `.dev.vars.example` 的字段名在 Worker secrets 配置对应客户端 ID、Secret、一次性随机 `BOOTSTRAP_SECRET` 和独立的 `JWT_SIGNING_SECRET`。本地变量文件不会自动配置远端。公开动态客户端注册前配置限流与容量，暂不用可关闭 `OAUTH_DCR_ENABLED`。
3. 使用附件时填私有 R2 桶名与 S3 端点，以 secrets 设置限定桶权限的访问密钥，检查浏览器来源、上传 CORS、配额和定时回收。暂不用时移除示例端点和桶名，勿验收附件功能。
4. 运行 `node scripts/check-install.mjs --deployment`，再执行 `pnpm typecheck` 和 `pnpm build:web`。静态检查仅支持根级 JSONC 模板布局，不读取远端密钥，不验证资源归属或连通性。默认不带参数检查公开模板。在 Git 工作区中，两种模式均检查 Git 索引和未忽略文件名，不能检测所有内容泄漏。另行审阅暂存差异、截图和日志。账单、映射、备份、凭据留在仓外私有目录，目录权限 700、文件 600，禁用命令跟踪和终端录制。
5. 以下仅供获授权的部署者在复核账号和目标库后逐条执行。已有库先完成下节备份。首启前限制访问，确保首个登录者是部署者。

```sh
pnpm exec wrangler d1 migrations list DB --remote --config wrangler.jsonc
pnpm exec wrangler d1 migrations apply DB --remote --config wrangler.jsonc
pnpm exec wrangler deploy --config wrangler.jsonc
```

打开站点检查 `/healthz`，用引导密钥完成第三方登录，确认管理员和个人空间，立即移除引导密钥。退出并再次登录，检查邀请注册和空间隔离。上线前另验真实 OAuth 回调、Web 月报回查和启用的附件路径。

## 升级和灾难恢复

- 先记录运行版本、迁移清单、资源绑定、空间与各表行数、关键月报版本和摘要。保留旧构建及密钥恢复途径。暂停写入和定时任务，等待在途上传、批次和附件回收结束。确认同一时间点后，在仓外受限加密位置全量导出 D1 SQL，另存私有 R2 原件及逐对象键、大小、内容类型与 SHA-256 清单。认证与会话也在 D1 中。禁止把备份发到 Issue、日志或公共存储。
- 例如在已设置 `BACKUP_DIR` 的私有目录使用全新文件名，执行 `pnpm exec wrangler d1 export DB --remote --config wrangler.jsonc --output="${BACKUP_DIR:?}/ledger.sql"`。校验并记录文件摘要。在隔离的新库试还原，确认迁移记录与旧版本一致，才允许对目标库按上节顺序升级。只追加缺失迁移，禁止编辑历史 SQL。当前从 0011 升级依次应用 0012、0013、0014、0019、0020。以仓内迁移文件为准，无需补齐中间编号。
- 恢复时保留故障库，禁止直接覆盖。用单独的 `wrangler.local.restore.jsonc` 绑定全新空库和独立桶，核对 ID 与生产不同，隔离外部访问、定时任务及登录回调。校验备份摘要后执行 `pnpm exec wrangler d1 execute DB --remote --config wrangler.local.restore.jsonc --file="${BACKUP_DIR:?}/ledger.sql"`。按原键还原 R2，逐项核对清单和附件引用，检查对象缺失与额外对象。SQL 导出不包含 R2 原件或 Worker secrets。
- 使用与备份匹配的构建，检查 `PRAGMA foreign_key_check` 返回空、迁移表、行数、空间成员、账单批次、月报版本与摘要、实时重算及附件下载。确认恢复点之后的写入损失范围，处理可能重新生效的旧会话和令牌。任一差异未解释就停止切换。验收并获准后再切换绑定、恢复流量和定时任务。仅回退 Worker 代码前必须确认旧版兼容当前表结构。

## 排错

| 现象 | 下一步 |
| --- | --- |
| 离线安装缺包或原生程序无法启动 | 遇到 ERR_PNPM_NO_OFFLINE_META 时检查 pnpm 元数据缓存。核对 Node、pnpm、平台架构及依赖缓存，确认允许本机回环和临时目录执行 |
| 首启无提供方、回调失败或 403 | 对照 origin、回调、提供方开关和 secrets，重新同源登录获取会话与 CSRF，已初始化的站点走正常登录 |
| 表不存在或资产 404 | 对照目标 DB 的迁移清单，确认构建目录与 ASSETS 路由，健康检查不能证明迁移完成 |
| 上传中断或月核 409 | 先查批次，用相同文件、映射和授权续传或续提。预览过期时刷新凭证与底账再确认，回执丢失先查版本 |
| 钱包覆盖但银行不平 | 逐卡比对两方向发生额、期初期末、币种、未分配资金腿和待核项，勿用账内结果倒填凭证 |
