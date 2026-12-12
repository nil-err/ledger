# Ledger 单机自托管

从仓库根目录操作。该入口使用 Node.js 24 的内置 SQLite，适合单机、单进程和小规模家庭使用。Cloudflare 继续使用独立的 Workers、D1 和 R2 入口，见[安装说明](first-run.md)。两套实例不自动同步，不能将仅含 D1 的导出直接当作完整自托管备份。

## 构建和合成测试

使用 Node.js 24.23.0、pnpm 12.26.0、Docker Buildx 和 Compose v2。构建需要拉取公开依赖和基础镜像。构建上下文只放公开源码，私有配置与数据放在仓库外。

```sh
pnpm install --frozen-lockfile
pnpm test:selfhost
export LEDGER_IMAGE="ledger:$(git rev-parse --short=12 HEAD)"
docker buildx build --platform linux/arm64 --load -t "$LEDGER_IMAGE" .
```

请从干净、已集成的修订构建，同一标签只用于同一份源码。构建阶段在宿主架构运行 Vite，最终镜像用目标架构 Node，只复制 Web、打包入口和 SQL。运行时无需 pnpm、Wrangler 或 Cloudflare 账号。离线且依赖齐备时可在安装命令增加 `--offline`。测试用临时库、回环 HTTP 和本地密码登录，覆盖空库、非空升级、迁移失败回滚、重启、权限、MCP、上传确认、恢复与损坏检测。

## 首启与 HTTPS 反代

1. 在本地持久磁盘准备全新数据目录和独立配置文件。设置 `LEDGER_DATA_DIR`、`LEDGER_CONFIG_FILE` 为绝对路径。容器内 node 用户（UID/GID 1000，使用 rootless 或用户映射时按实际映射换算）须能读写目录、读取配置。目录 0700，配置 0600。禁止共享网络盘、并行副本和公开目录。空目录会创建数据库，已有实例先核实挂载和备份。
2. 将[配置模板](../selfhost/.env.example)复制到私有文件，按 Node dotenv 格式填写。外部源 `PUBLIC_ORIGIN` 精确填写如 `https://ledger.example.com:8443`。用密码管理器分别生成三个独立随机值（每个 32 随机字节编码为 base64url）。`JWT_SIGNING_SECRET` 用于 MCP，`TOTP_KEY` 用于加密验证器密钥，须分别安全备份且重启保持不变。`BOOTSTRAP_INVITE_CODE` 是首页首次注册使用的一次性邀请码。如果没有设置该字段，仍兼容旧配置 `BOOTSTRAP_SECRET`。
3. 同机反代终止 TLS，仅放行指定主机和端口，首启阶段限制为管理员来源。将根路径及全部子路径原样转发到 `http://127.0.0.1:8080`，要换宿主端口可设置 `LEDGER_PORT`。保留 Origin、Sec-Fetch-Site、Cookie、多个 Set-Cookie、Authorization、Content-Length、If-None-Match 与查询参数。关闭缓存、请求体和敏感头日志，访问日志不要记录查询串或完整 URL。限制登录、动态注册和上传并发，反代须允许 32 MiB 的账单原件，附件仍限 20 MiB。应用用固定 PUBLIC_ORIGIN 构造请求，忽略转发头与 CF 地址头。应拒绝外部直连容器。
4. 运行以下命令，按下节完成首次设置。确认管理员与个人 Space 后，复查正常登录、邀请注册、PAT 与 `/mcp`。首次注册成功时已核销邀请码，服务重启后仍然失效。部署者可从配置中移除该值。只有修改了配置才需要重建容器以重挂载配置文件。

```sh
docker compose config --quiet
docker compose up -d --no-build --wait
curl -fsS "http://127.0.0.1:${LEDGER_PORT:-8080}/health"
```

`/health` 检查 SQLite 可查询，原 `/healthz` 保留。MCP 可使用 PAT。OAuth 动态注册默认关闭，开启前设置容量并在反代按真实来源限流，应用内回退限流对所有来源共用一个计数器。不要向公网开放未经保护的临时测试实例。

## 浏览器首次使用

部署者只在新库启动。保留旧库及其原始备份，不迁移旧身份。通过有访问控制的密码库将 `BOOTSTRAP_INVITE_CODE` 单独交给首位管理员。邀请码在使用前等同于管理员创建权，遗失时应立即更换。首位管理员注册时，数据库会在创建用户和个人空间的同一事务中永久关闭首启。

1. 管理员在浏览器打开站点首页，在「首次注册管理员」填写邀请码并设置用户名与密码。注册后自动登录并进入「导入审核」。后续用户通过登录页的「使用邀请码注册」建号。
2. 在「设置」输入当前密码，点「开始绑定」。用验证器扫码，单独保管一次性恢复码，输入 6 位验证码并确认开启。二维码只在本页生成。
3. 退出后输入用户名、密码和新验证码。刚用过的验证码不能重复使用，请等下一次刷新。丢失验证器时在验证码栏输入一次性恢复码，登录后立即重新绑定。关闭两步验证需当前密码和新验证码。忘记密码或同时丢失验证器与恢复码时不提供绕过方式。
4. 在「导入审核」选择文件，读取并预览后上传草稿。核对批次详情后点「确认提交」入账。之后从批次列表按文件名找到详情，点「下载原件」。

## 升级与冷备份

记录当前完整镜像标识、迁移清单和需要复查的账务摘要。备妥可恢复的旧镜像和独立加密保管的登录配置。暂停外部访问，等待上传、写入和回收完成，停止唯一实例。以下命令假定操作者有数据目录权限并能保留属主和权限。BACKUP_DIR 为仓库外加密存储上的**新目录**。任一步失败都应停止，不覆盖旧副本。

```sh
set -eu
umask 077
docker compose stop ledger
test -f "${LEDGER_DATA_DIR:?}/ledger.sqlite"
mkdir -m 700 "${BACKUP_DIR:?}"
cp -a "$LEDGER_DATA_DIR" "$BACKUP_DIR/data"
(cd "$BACKUP_DIR" && sha256sum data/ledger.sqlite > SHA256SUMS)
docker run --rm --network none --read-only \
  --mount "type=bind,src=$BACKUP_DIR/data,dst=/data,readonly" \
  "${LEDGER_IMAGE:?}" node dist/server/main.mjs --verify
```

冷备覆盖整个目录，包含可能存在的 SQLite 辅助文件。数据库含登录、令牌状态、账务、附件、待处理文件及回收队列。等待干净关库再复制，发现异常停机遗留日志时保留整份原件，在隔离的可写副本上按原版恢复并重新冷备。校验命令只读检查 SQLite 完整性、外键、附件及账单原件引用、批次原件大小和摘要，以及所有本地对象字节的 SHA-256。备份摘要与镜像版本另存可信位置。

先在新目录试恢复，再用目标版本在副本上试升级。核验通过后设置新的 LEDGER_IMAGE 并执行 `docker compose up -d --no-build --wait`。启动自动按文件编号顺序补齐缺失迁移，每个文件与迁移记录在同一事务提交。失败后之前成功的文件会保留。已执行的迁移必须是当前清单的前缀，遇到未知版本或乱序即拒绝启动。已有迁移不能重写、改名或在已发布编号前插入。升级失败保留现场，使用旧镜像配套的旧备份恢复。

## 恢复到独立目录

使用备份时的镜像，先验证摘要。RESTORE_DIR 必须是不存在的新路径。隔离网络，不与运行实例共享目录，不覆盖故障库。

```sh
set -eu
(cd "${BACKUP_DIR:?}" && sha256sum -c SHA256SUMS)
test ! -e "${RESTORE_DIR:?}"
cp -a "$BACKUP_DIR/data" "$RESTORE_DIR"
docker run --rm --network none --read-only \
  --mount "type=bind,src=$RESTORE_DIR,dst=/data,readonly" \
  "${LEDGER_IMAGE:?}" node dist/server/main.mjs --verify
```

在隔离主机上将 LEDGER_DATA_DIR 设为恢复目录，挂载配套配置，用独立 Compose 项目和回环端口启动。确认健康检查、迁移、用户与 Space、账户余额、月报快照及附件下载。恢复可能使旧会话、PAT 和刷新令牌重新生效，切换前核实恢复点之后的数据损失和撤销记录，重新吊销相关凭证。确认后再恢复外部流量。

## 存储与集成边界

- Node 向现有 `createApp` 注入 `ObjectStoragePort`。私有对象以 BLOB 存入同库的 `local_objects`，只由 Node 初始化，不改变 D1 迁移。保留附件的权限、配额、暂存、条件复制、确认和租约回收（每分钟执行）。文件路径不会映射到 Web 目录。现有 Cloudflare 签名直传保持原样。
- `/_private/object` 只接受签名限定的操作，PUT 校验长度、类型和禁止覆盖条件。短链持有者在有效期内可使用，重启后需重新签发。账单原件由导入接口鉴权，进程内调用签名 PUT，以独立键前缀保存在同一 SQLite 库中，不参与附件回收。下载时核对大小与 SHA-256，恢复后也应按[导入说明](../statements/README.md)核验原件。适配器单对象上限 32 MiB，附件业务仍为 20 MiB。同步 SQLite 和内存缓冲适合低并发，需为暂存、定稿、事务日志和备份留足磁盘空间。
- 独立开发运行可设置 `LEDGER_DATA` 指向私有目录、`LEDGER_CONFIG` 指向私有配置，执行 `node dist/server/main.mjs`。默认只监听回环 8080。不要将运行时配置传给构建阶段。
