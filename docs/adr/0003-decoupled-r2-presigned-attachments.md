# ADR-0003: 附件采用 R2 Presigned URL 直传直下，与文本入账解耦

小票、发票原图等 **Attachment** 的文件传输与文本/结构化记账彻底解耦：远程 MCP 工具仅负责结构化记账并按需返回短时单次 Web 上传链接，不接收也不返回二进制或 Base64 大图；本地 Agent 与 iOS 快捷指令则通过 PAT 保护的 Presigned Upload API 获取直传凭证。所有上传与下载均由客户端持短时 R2 Presigned URL 直连 Cloudflare R2，不经 Worker 代理传输或压缩图片，以严格避开 Workers 免费版 10ms CPU 时间上限；D1 侧维护独立 `files` 表执行 `space_id` 级成员鉴权、MIME 类型/单文件大小限制与空间总配额控制。

## Considered Options

- **通过 Streamable HTTP MCP 工具参数直接传 Base64 原图**：拒绝。手机拍摄小票与 PDF 发票经 Base64 编码后体积膨胀，既消耗 LLM 上下文与客户端请求额度，也容易触发 Worker 内存与 CPU 限制。
- **由 Cloudflare Worker 代理上传下载并在 Worker 内做图片压缩**：拒绝。在 Worker 内解码、缩放与重编码高清图片极易超出 10ms 免费版 CPU 配额并引发超时失败。
- **使用公开 R2 Bucket + 随机不可预测 URL 直接访问附件**：拒绝。小票与发票含个人消费与报销敏感信息，必须经由每次请求的 `space_members` 鉴权后再按需签发短时 Presigned URL。

## Consequences

- 附件上传分为「申请 Presigned URL（写入 `pending` 元数据）→ 客户端直传 R2 → 确认落盘（校验对象并转 `active`）」三步，需要配套清理超期未确认的孤儿记录与 R2 对象。
- R2 Bucket 必须为 Web 看板来源配置允许 `PUT` 的 CORS 策略，且 S3 兼容签名凭据仅保存在 gitignored 的部署密钥中。
- 存储签名与对象校验通过 `ObjectStoragePort` 注入 **Adapter**，测试套件使用内存 Fake 实现即可完整验证空间隔离、MIME/大小校验与总配额门禁，无需依赖真实 R2。
