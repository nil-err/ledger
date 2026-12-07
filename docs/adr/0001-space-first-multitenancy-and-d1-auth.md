# ADR-0001: Space-first 多空间隔离与全 D1 认证状态存储

系统采用 Space-first 多空间隔离模型：每个 **User** 注册后自动拥有一个 **Personal Space**，并可按需创建或加入多个 **Household Space**；所有业务数据严格归属单一 `space_id`，不在共享空间内叠加记录级 `private/shared` 可见性字段。所有凭证（OAuth 2.1 签发的无状态签名 JWT Access Token 与个人可吊销 PAT）均仅绑定 `user_id` 而绝不写死 `space_id`，每次请求实时查询 `space_members` 校验成员资格；同时所有认证易变状态（OAuth 授权码、Refresh Token、吊销记录、DCR 客户端表、邀请码与 Web Session）全部持久化在 D1，严禁使用 Cloudflare KV 存储高频写状态。

## Considered Options

- **共享空间内叠加记录级 `private/shared` 可见性字段**：拒绝。混合可见性会导致汇总报表、合并支付分摊、退款与报销关联处处需要按人过滤，极易引入越权泄漏或统计口径错乱；个人与家庭账本分离为独立 **Space** 边界最清晰。
- **把 `space_id` 或成员角色写死在静态 Token / PAT 中**：拒绝。成员被移出 **Household Space** 或变更角色后无法实时生效，且每次加入新空间都需要重新签发客户端凭证。
- **使用 Cloudflare KV 存储 OAuth 授权码、Refresh Token 与 DCR 客户端**：拒绝。KV 免费版存在每日 1,000 次写入配额上限，在 OAuth Token 轮换与 DCR 重试场景下极易触顶，且 KV 最终一致性会破坏授权码一次性消费与立即吊销语义。
- **公网开放注册 + 邮箱密码登录**：拒绝。本项目定位为个人与小范围自托管系统，关闭开放注册并采用「管理员首启初始化 + 邀请码注册 + 第三方 OAuth（GitHub/Google，按环境变量开关）」可避免自建 SMTP 发信与密码找回链路。

## Consequences

- 所有业务查询、写入与 MCP 工具调用都必须显式解析目标 `space_id`（入参优先，否则回退用户默认空间），并在每次请求中实时校验 `space_members`。
- `/oauth/register`（DCR）暴露在公网地址时，必须在 D1 侧叠加请求限流与注册客户端总数上限，防止匿名滥用刷爆表空间。
- 成员增删或切换默认 **Space** 即刻生效，无需重新配置本地 CLI PAT 或重新走远程 MCP 的 OAuth 授权流程。
