# Ledger

面向个人与小范围家庭的自托管收支台账、轻量垫付报销、月度对账与 MCP 记账系统。单容器运行于 **Node.js 24 + 内置 `node:sqlite`（WAL）+ 本地内容寻址文件对象（`/data/objects/<sha256>`）**，零外部数据库或云存储依赖。

## 5 行 Docker 快速启动

```sh
cp selfhost/.env.example /path/to/ledger.env   # 填入 PUBLIC_ORIGIN 与 3 个独立 32 字节随机密钥
mkdir -m 700 -p /path/to/ledger-data
export LEDGER_DATA_DIR=/path/to/ledger-data LEDGER_CONFIG_FILE=/path/to/ledger.env LEDGER_IMAGE=ledger:local
docker buildx build --load -t "$LEDGER_IMAGE" .
docker compose up -d --no-build --wait && curl -fsS "http://127.0.0.1:${LEDGER_PORT:-8080}/health"
```

反代将 HTTPS 流量原样转发到 `http://127.0.0.1:8080` 后，打开首页使用 `BOOTSTRAP_INVITE_CODE` 完成首位管理员注册并绑定 TOTP 即可使用。详细部署、离线安装与恢复指南见 [单机自托管指南](docs/selfhost.md)。

## 在线热备份（WAL 模式）

数据库固定运行于 `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;`，可在不中断服务的情况下执行一致性在线热备份：

```sh
mkdir -m 700 -p "$BACKUP_DIR"
sqlite3 "$LEDGER_DATA_DIR/ledger.sqlite" ".backup '$BACKUP_DIR/ledger.sqlite'"
cp -a "$LEDGER_DATA_DIR/objects" "$BACKUP_DIR/objects"
docker run --rm --network none --read-only \
  --mount "type=bind,src=$BACKUP_DIR,dst=/data,readonly" \
  "$LEDGER_IMAGE" node dist/server/main.mjs --verify
```

## 核心能力

- **多空间隔离与安全认证**：每名用户自动拥有 **Personal Space**，按需创建共享 **Household Space**；支持管理员首启 + 邀请码准入、PBKDF2-HMAC-SHA256 本地密码、AES-256-GCM 加密 TOTP、修改密码与一键吊销全部会话（`token_version` 全局撤权）、OAuth 2.1（PKCE S256 + RFC 8707 资源绑定 + DCR）以及可吊销 PAT（含空间绑定的 `imports:ingest` 与单批 `imports:draft` 受限令牌）。
- **严谨账务内核**：全链路整数分（`*_cents`）与 `BigInt` 整数比率汇率换算（零浮点误差）、Space-first 复合外键 `(space_id, id)`、`BEGIN IMMEDIATE` 同步事务零竞态、两层账户模型（**Payment Channel** / **Funding Account**）、合并支付分摊与冻结审计、消费明细级（**Order Item**）唯一真相源、分摊退款与独立汇兑损益、不计入收支的内部资金流转。
- **个人轻量报销闭环**：按明细勾选建单（单条明细最多归属一张有效报销单）→ 提交锁定分摊 → 登记打款入银行卡（计入月度银行资金对账）→ 退款超额提醒与现金退回，全程在 `BEGIN IMMEDIATE` 事务内闭环。
- **多源账单导入与月度对账**：浏览器本地解密微信 `.xlsx` 与解析支付宝 / 银行 CSV（UTF-8 优先自动回退 GB18030、优雅截断表尾汇总、单行待核不阻断整月账单）、持久化平台映射配置、单步原子落盘原件与发票附件（`tmp -> fsync -> rename` 至 `/data/objects/<sha256>`，回滚或删除后无引用即时清理）、人工 Web 确认入账（MCP 禁止直接 `commit`）、月度钱包与银行双口径对账快照（自动排除零流水已归档卡）。
- **固定资产**：在「记一笔」或「待核对」选择固定资产购置，默认每条明细建一张卡，可取消勾选。也可在「资产」补录旧物，成本留空表示未知，填 0 表示免费取得。可查看保修、上传凭证、登记处置，售出时可同时记录闲置变现收入。
- **消耗品**：购置时可直接关联品目，也可稍后在「消耗品」认领。开封一件后，标记用完即可积累使用周期。清单提醒低库存和预计用完日期，支持补录、归档和恢复。Agent 可使用 `manage_consumable`。
- **AI Agent 原生接口**：无状态 Streamable HTTP MCP（`/mcp`，`0.3.0`，15 个精简工具全部 `< 1.8 KiB`），支持日常记账、查询汇总、固定资产管理（`manage_fixed_asset`）、报销与待核队列处理及一次性 Web 附件上传票据。

## 本地开发与验证

需 Node.js 24.2+ 与 pnpm 12.26.0：

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm test
pnpm demo
```

## 文档索引

- [docs/selfhost.md](./docs/selfhost.md) — 单容器 Docker 部署、HTTPS 反代、在线 WAL 热备与冷备恢复、完整性校验
- [docs/architecture.md](./docs/architecture.md) — 单容器 Node + SQLite + `/data/objects/<sha256>` 架构蓝图、数据库契约、凭证边界与模块划分
- [statements/README.md](./statements/README.md) — 账单导入格式、映射配置与自动化 API（`imports:ingest` / `imports:draft`）
- [GLOSSARY.md](./GLOSSARY.md) — 领域规范词汇表
- [docs/monthly.md](./docs/monthly.md) · [docs/review-center.md](./docs/review-center.md) — 月度对账与待核处理说明
- [AGENTS.md](./AGENTS.md) — 公开仓隐私红线与协作规范

## 公开仓隐私声明

本仓库为公开仓库，严禁提交任何真实账单、CSV/Excel 导出文件、银行卡号或卡尾号、真实个人域名、服务器路径、密钥或个人身份信息。所有运行配置放在仓库外或 `.gitignore` 覆盖的私有 `.env` 文件中。

## License

Licensed under the [MIT License](./LICENSE).
