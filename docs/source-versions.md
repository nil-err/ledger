# 重叠账期的 Source Record 修订

`0013_source_versions.sql` 依赖 M2 的 `0011`，不依赖草稿授权迁移。先升级再启用导入，升级期间暂停旧版导入写入。迁移只为既有 Source Record 补事件键，不改载荷、映射或财务表。历史行可用保存的分片输入重算摘要。缺失原输入时，遇到同事件的新提交保守待核。

## 行输入与重放

- 在 Space、`source_platform`、`source_layer` 内，用来源账户、事件类型和交易标识识别同一事件。分片行传稳定的 `source_account_id`，旧客户端可回退至 `channel_account_id`，两者都缺失时同平台同层共用空账户。不要把导出文件名、卡尾号或资金账户当作来源账户。账户应在本地预览确认，并随分片内容参与授权。
- 事件类型采用行的 `direction`，包括按状态被判为噪声前的原始方向。退款优先用 `external_refund_no`，银行优先用 `bank_ref_no`，电商优先用 `merchant_order_no`，其余使用 `external_trade_no`（兼容 `external_payment_no`）。退款流水的交易号必须指向本次退款，原单号另传 `original_external_order_no`。原单状态变成“已退款”仍为支出事件。
- 服务端对去掉顶层 `source_row_key` 和 `source_updated_at` 的完整行做规范 JSON 的 SHA-256 摘要。字段顺序、导出位置变化不增账。原始载荷也参与比较，请把导出时间、行号等文件元数据留在行外。来源有可靠更新时间时传带时区的 `source_updated_at`，缺失时不凭到账顺序推断新旧。
- 同事件已见摘要计入 `deduped_count`。新摘要单独保存，计入 `accepted_count`、`row_count` 和 `conflict_count`，不产生财务实体。另一未提交批次占用该财务事件时返回 `409 source_event_in_progress`，待其提交或回滚后重试。完全相同的噪声行沿用 M2 去重行为。

## 复核

`list_records` 返回原始行键、来源账户、摘要、更新时间与 `revision`。修订包含首条记录与传入版本的记录号、批次、摘要、时间、状态、金额和币种，以及比较时的最新记录号。已知来源时间早于已见最新时间时记 `late`。金额或币种冲突优先标记 `source_amount_conflict`。内容缺少交易标识时，财务行只按原始行键区分待核证据。同平台同层跨来源账户复用交易号时，新账户进入待核，避免旧匹配器跨账户自动关联。

所有修订在提交后仍为 `conflict`。即使分片提交之间发生人工编辑、分摊冻结或退款，也不会更新原记录、自动挂接或冲减。现有复核可选择 `keep_existing`，通用 `apply_incoming` 拒绝代替历史报表修订审批。后续报表修订应单独校验审批范围与目标版本。
