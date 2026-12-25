# AGENTS.md

`nil-err/ledger` 是面向个人与小范围多用户/多家庭的收支台账、轻量垫付报销（含发票）、月度对账与待核管理系统。主交互面向 AI Agent（无状态 Streamable HTTP MCP），辅以极简 Web 看板用于查看筛选、账单导入审核、待核对确认与轻量操作。

## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues for `nil-err/ledger` via `/usr/bin/gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five canonical triage roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` and `docs/adr/` at repo root). See `docs/agents/domain.md`.

## 技术栈与核心约束

- **运行与存储**：单容器 Node.js 24 + 原生 `node:sqlite`（`WAL` + `synchronous = NORMAL` + `busy_timeout = 5000` + `foreign_keys = ON`，单连接 `BEGIN IMMEDIATE` 同步事务）+ 内容寻址文件系统对象存储（`/data/objects/<sha256>`，单步 `tmp -> fsync -> rename` 原子落盘）+ Vite 构建的静态 Web 前端。
- **语言与框架**：TypeScript + Hono + 无状态 Streamable HTTP MCP（`0.3.0`）。
- **认证与准入**：管理员首启初始化 + 邀请码注册（关闭公网开放注册）；PBKDF2-HMAC-SHA256 本地密码与 AES-256-GCM 加密 TOTP；改密与一键全量撤权递增 `users.token_version`；标准 OAuth 2.1（PKCE S256 + RFC 8707 + DCR，全部状态落 SQLite）与个人可吊销 PAT（含空间绑定 `imports:ingest` 与单批 `imports:draft` 受限令牌）。
- **人工智能边界**：MCP `manage_import_batch` 禁止直接执行 `commit`（正式入账仅允许人工在 Web 核对确认）。
- **金额与时间**：所有金额统一以整数“分（`*_cents`）”存储并用 `BigInt` 计算汇率/分摊，严禁浮点数金额计算；每个 **Space** 独立配置 **Base Currency**（默认 `CNY`）与默认时区（默认 `Asia/Shanghai`），所有自动回填日期必须按空间时区计算而非 UTC。
- **架构与设计文档**：开发前先通读 `GLOSSARY.md`、`docs/selfhost.md`、`docs/architecture.md` 与 `docs/adr/`。

## 公开仓库隐私红线

本仓库为公开仓库（Public Repository），所有提交、Issue、PR、测试样例与文档必须严格遵守：

1. **零真实业务数据**：严禁提交真实账单、CSV/Excel 导出文件、发票原图、真实银行卡号或卡尾号、真实收付款账号或订单号。
2. **零真实部署信息**：严禁提交真实个人域名、服务器 IP、真实生产数据目录或私有环境变量配置；仓库仅追踪脱敏模板（`selfhost/.env.example`），实际配置放在仓库外或 `.gitignore` 覆盖的本地 `.env` 文件中。
3. **零密钥与个人隐私**：严禁提交任何 OAuth Secret、Signing Key、PAT、Token、Cookie、邮箱或住址等个人信息；样例数据一律使用虚构占位值（如 `example.com`、`acct_demo_01`）。

## Domain Modeling 与 Deep Module 原则

- **术语一致**：代码符号、MCP 工具契约、测试名称、Issue 标题与文档统一使用 `GLOSSARY.md` 中的规范术语，避免使用 `_Avoid_` 列出的同义词；`GLOSSARY.md` 本身保持纯粹领域词汇，不写入 SQL、框架或字段名等实现细节。
- **尊重 ADR**：遇到与 `docs/adr/` 冲突的改动必须显式说明理由并先讨论，不得静默绕过。
- **深模块（Deep Modules）**：遵循 `codebase-design` 词汇（**Module**、**Interface**、**Seam**、**Adapter**）：
  - 优先把复杂业务规则（分摊重算、幂等勾稽、报销闭环、多源导入与月度对账）收敛到小接口、深实现的模块内部，避免薄封装透传。
  - **测试面即接口面（The interface is the test surface）**：优先在最高有效 **Seam** 上用真实 `node:sqlite` 与临时目录 `FileObjectStore` 做行为测试，仅对时钟等非确定性依赖引入 **Adapter**，避免为单实现制造假抽象。
  - **替换而非叠加（Replace, don't layer）**：模块深化后，用接口级行为测试替代绑定内部实现的碎单元测试。

## Git 提交与 PR 门禁

- **分支与 PR 流程**：严禁直接 push 到 `main`；所有改动必须在独立分支（推荐独立 worktree）开发并通过 PR 合入；未经明确指示严禁自行合并 PR。
- **提交信息与身份**：使用中文 Conventional Commits 风格（如 `docs: ...`、`feat: ...`、`fix: ...`、`refactor: ...`、`chore: ...`）；本仓库为个人公开项目（非企业仓），提交身份使用 `nil-err <24436433+nil-err@users.noreply.github.com>`，不附加企业代码提交标记。
- **CLI 规范**：Devbox 环境统一使用 `/usr/bin/gh`；多行 commit message 用 `git commit -F <file>`，多行 PR/Issue 正文用 `--body-file <file>`。
