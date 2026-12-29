# Ledger 单容器自托管部署指南

Ledger 唯一运行时为 **Node.js 24 单容器**，内置 `node:sqlite`（`WAL` 模式 + `BEGIN IMMEDIATE` 同步事务）与本地内容寻址文件对象存储（`<DATA_DIR>/objects/<sha256>`），适合个人与小规模家庭在 Linux/ARM64 或 x86_64 主机上长期稳定运行。

## 快速构建与测试

需要 Node.js 24.2+、pnpm 12.26.0、Docker Buildx 与 Compose v2。构建上下文仅包含公开源码，私有配置与数据目录放在仓库外部。

```sh
pnpm install --frozen-lockfile
pnpm typecheck && pnpm build && pnpm test
export LEDGER_IMAGE="ledger:$(git rev-parse --short=12 HEAD)"
docker buildx build --load -t "$LEDGER_IMAGE" .
```

默认按宿主机原生架构构建（`amd64` / `arm64` 均可直接构建与运行；仅跨架构构建时按需传入 `--platform`）。多阶段 `Dockerfile` 在构建阶段编译静态前端与 `dist/server/main.mjs`，运行镜像仅含 Node 24、静态资产、单文件服务端、恢复演练脚本与 `migrations/` 下的 SQL 迁移，并内置每 30 秒检查 `/health` 的 `HEALTHCHECK`。

## 首启与 HTTPS 反代

1. **准备数据目录与配置**：在本地持久磁盘创建数据目录（`chmod 700`）和独立配置文件（`chmod 600`），容器内 `node` 用户（UID/GID 1000）须拥有数据目录读写权限与配置文件读权限。禁止将 SQLite 放到 NFS/SMB 网络盘或被多容器同时挂载。
2. **填写配置**：复制 [selfhost/.env.example](../selfhost/.env.example) 到私有路径（如 `/srv/ledger/ledger.env`），设置：
   - `PUBLIC_ORIGIN`：浏览器访问的精确源（无尾斜杠，如 `https://ledger.example.com`）；
   - `BOOTSTRAP_INVITE_CODE`、`JWT_SIGNING_SECRET`、`TOTP_KEY`：分别由密码管理器生成的 3 个独立 32 字节随机值（base64url）。`JWT_SIGNING_SECRET` 与 `TOTP_KEY` 须安全备份并保持重启不变。
3. **配置反代**：同机反代（如 Caddy / Nginx）终止 TLS 并转发至 `http://127.0.0.1:${LEDGER_PORT:-8080}`：
   - 保留 `Origin`、`Sec-Fetch-Site`、`Cookie`、多个 `Set-Cookie`、`Authorization`、`Content-Length`、`If-None-Match` 与查询串；
   - 关闭静态以外的缓存，严禁在访问日志中记录请求体、Cookie、Authorization 或查询参数；
   - 放行至少 32 MiB 请求体（账单原件上限 32 MiB，附件上限 20 MiB），拒绝外部直连容器端口。
4. **启动与健康检查**：Compose 保持根文件系统只读，给 `/tmp` 挂载 64 MiB 可写 tmpfs 供临时文件使用。自定义容器配置时请保留该挂载，SQLite 数据库与原件仍持久化在 `/data`。

```sh
export LEDGER_DATA_DIR="/path/to/ledger-data"
export LEDGER_CONFIG_FILE="/path/to/ledger.env"
docker compose config --quiet
docker compose up -d --no-build --wait
curl -fsS "http://127.0.0.1:${LEDGER_PORT:-8080}/health"
```

- `/health` 与 `/healthz` 会实时执行 SQLite `SELECT 1` 探活，数据库不可读或异常时返回 HTTP `503`。启动和每小时维护会统计缺失或大小异常的活跃对象，`/health` 的 `damaged_objects` 和设置页显示最近检查结果。关联原件异常会阻止该批次追加分片与提交，恢复后用 `--verify` 完整校验。
- 服务端每小时自动清理过期 OAuth 凭证并扫描清理未被引用的孤儿对象文件；未捕获异常仅输出脱敏后的结构化 JSON 日志（方法、路径、错误类型与堆栈摘要，不打印请求体与凭证）。

## 浏览器首次使用

1. 打开首页，在「首次注册管理员」输入 `BOOTSTRAP_INVITE_CODE`、用户名与强密码（≥ 12 位）。首启在同一事务内创建管理员与个人空间并永久关闭初始化，后续可从配置文件中移除 `BOOTSTRAP_INVITE_CODE`。
2. 在「设置」完成 TOTP 两步验证绑定并离线妥善保存一次性恢复码；支持随时修改密码（自动递增 `token_version` 吊销其他全部 Web 会话与 OAuth 令牌）或一键吊销所有会话。
3. 通过邀请码引入家庭成员，在「设置」管理资金账户、两级分类、个人 PAT（含空间绑定的 `imports:ingest` 桥接令牌）及账单映射配置。
4. 在「导入审核」上传微信 `.xlsx` 或支付宝 / 银行 CSV，预览确认后点「确认提交」入账。

## 在线热备份（推荐，WAL 模式）

Ledger 在打开 SQLite 时固定启用：
- `PRAGMA journal_mode = WAL;`
- `PRAGMA synchronous = NORMAL;`
- `PRAGMA busy_timeout = 5000;`
- `PRAGMA foreign_keys = ON;`
- `PRAGMA temp_store = MEMORY;`

本地先执行 `pnpm build:selfhost`，运行镜像内可直接使用随附的脚本。将备份父目录挂载为可写私有目录，预留两份数据的磁盘空间。目标目录必须尚不存在。

```sh
node scripts/backup-restore-drill.mjs "${LEDGER_DATA_DIR:?}" "${BACKUP_DIR:?}"
# 容器内示例，需另挂载 /backup
# node scripts/backup-restore-drill.mjs /data /backup/snapshot
```

脚本使用 Node SQLite 在线备份 API 获取一致快照，复制对象（跳过写入中的 `.tmp`），再恢复到备份目录下的独立临时目录，逐文件比对 SHA-256。它调用 `node dist/server/main.mjs --verify` 只读验证恢复副本，随后仅在临时副本中修改一个活跃对象的字节（无活跃对象时损坏数据库），要求校验失败。临时副本在退出时清理，全部通过才写入 `SHA256SUMS`。若复制期间有附件删除或空间解散导致对象缺失，演练会失败，请在低峰期换新目录重试。不要使用没有清单的失败副本。

完整备份含登录凭据和原件，须限制访问，并另行保管配套密钥。设置页的空间导出只含业务数据和文件元数据，不能用于恢复整个实例。

### 全引用校验与恢复后撤销会话

演练和 `--verify-restored` 都做同一组检查，任何一项失败即退出码 1：

- `PRAGMA integrity_check` 为 `ok`，`PRAGMA foreign_key_check` 无违例。
- 自动发现所有名为 `sha256` 或以 `_sha256` 结尾的列（当前是 `files.sha256` 与 `import_batches.source_file_sha256`，后者只计已上传原件的批次），逐个引用核对 `objects/<sha256>` 存在、大小与登记一致、字节摘要与文件名一致。缺失、大小不符、摘要错误必须全为 0。新迁移新增此类列时自动纳入检查。
- 不被任何引用的孤儿对象与非法条目单列报告，不自动删除。
- 在副本上按服务端「一键吊销」同样的语句撤销所有用户的网页会话和 OAuth 令牌并递增 `token_version`，再确认没有可用会话。快照可能早于某次登出或改密，所以恢复后的实例不得沿用旧会话。个人访问令牌不自动吊销，仅报告数量供人工决定是否保留。

```sh
# 校验一个已解开的备份或恢复目录，--report 另存完整 JSON 报告
node scripts/backup-restore-drill.mjs --verify-restored "${RESTORED_DIR:?}" --report report.json
# 真正恢复时，把撤销会话写入该目录的数据库
node scripts/backup-restore-drill.mjs --verify-restored "${RESTORED_DIR:?}" --apply-revoke
```

### 定时加密备份

`scripts/backup-encrypted.sh` 通过环境变量配置，使用 SQLite 在线备份 API（不拷贝活的 WAL 文件）加对象目录生成一个加密归档，附带 `manifest.json`（时间点、迁移版本、数据库与对象摘要清单、可选桥接状态快照）、`.sha256` 与 `.meta.json`。归档在校验通过后才发布，默认保留最新 28 份。

```sh
export BACKUP_DATA_DIR=/path/to/ledger-data BACKUP_OUTPUT_DIR=/path/to/backups
export BACKUP_GPG_RECIPIENT=<gpg 公钥标识>        # 或 BACKUP_GPG_PASSPHRASE_FILE / BACKUP_AGE_RECIPIENT
# 可选：BACKUP_RCLONE_DEST、BACKUP_KEEP、BACKUP_BRIDGE_STATUS_URL（桥接的 /status）、BACKUP_SQLITE_MODE=sqlite3|node
scripts/backup-encrypted.sh
scripts/backup-encrypted.sh --self-test   # 临时目录内的离线端到端自测
```

只配置公钥时，主机无法解密，也就无法在备份时确认能解开，脚本只用校验和确认完整性；私钥或口令须离线分开保管，并定期用上面的 `--verify-restored` 在隔离环境解密核验。未配置任何加密方式时脚本拒绝运行，除非显式设置 `BACKUP_ALLOW_PLAINTEXT=1`。

## 停机冷备份与升级恢复

升级大版本前建议额外留存一份停机冷备：

```sh
set -eu
umask 077
docker compose stop ledger
mkdir -m 700 -p "${BACKUP_DIR:?}"
cp -a "${LEDGER_DATA_DIR:?}" "$BACKUP_DIR/data"
(cd "$BACKUP_DIR" && sha256sum data/ledger.sqlite > SHA256SUMS)
docker run --rm --network none --read-only \
  --mount "type=bind,src=$BACKUP_DIR/data,dst=/data,readonly" \
  "${LEDGER_IMAGE:?}" node dist/server/main.mjs --verify
```

`--verify` 以只读模式核对：
1. `PRAGMA integrity_check` 与 `PRAGMA foreign_key_check`；
2. 全部活跃附件（`files`）与活跃账单批次（`draft` / `committing` / `committed`）在 `/data/objects/<sha256>` 的存在性、字节大小与内容 SHA-256（已撤销 `rolled_back` 批次不再反向阻塞启动）；
3. 校验通过后更新 `LEDGER_IMAGE` 并 `docker compose up -d --no-build --wait`，启动会自动按序应用新增迁移（记录于 `schema_migrations`）。

### 恢复到新目录

```sh
set -eu
(cd "${BACKUP_DIR:?}" && sha256sum -c SHA256SUMS)
test ! -e "${RESTORE_DIR:?}"
mkdir -m 700 -p "$RESTORE_DIR"
cp -a "$BACKUP_DIR/ledger.sqlite" "$BACKUP_DIR/objects" "$RESTORE_DIR/"
docker run --rm --network none --read-only \
  --mount "type=bind,src=$RESTORE_DIR,dst=/data,readonly" \
  "${LEDGER_IMAGE:?}" node dist/server/main.mjs --verify
```

将 `LEDGER_DATA_DIR` 指向恢复目录并挂载配套配置启动即可。恢复历史快照后如存在需要作废的旧会话，请在首页使用「吊销全部会话」或修改密码。

## 存储布局说明

```text
<DATA_DIR>/
├── ledger.sqlite          # 主 SQLite 数据库（WAL 模式，业务、认证、元数据）
├── ledger.sqlite-wal      # WAL 日志（运行期自动 checkpoint）
├── ledger.sqlite-shm      # WAL 共享索引
└── objects/
    ├── .tmp/              # 单步写入临时文件（写入 -> fsync -> rename）
    └── <64-hex-sha256>    # 内容寻址原件与附件（天然去重，无引用即时/定时清理）
```

本地开发运行可直接设置 `LEDGER_DATA` 与 `LEDGER_CONFIG`，执行 `node dist/server/main.mjs`（默认监听 `127.0.0.1:8080`）。
