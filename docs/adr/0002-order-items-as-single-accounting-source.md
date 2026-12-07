# ADR-0002: 以 Order Item 作为全系统唯一记账与统计真相源

全系统将 **Category**、**Accounting Type**、实付分摊净额、**Refund** 归属以及 **Fixed Asset**、**Consumable** 与 **Reimbursement Item** 的关联全部下沉到 **Order Item**（`order_items`）明细层；单品或无明细账单在入库时自动生成 1 条默认 `order_item`，所有收支报表、分类统计、个人净支出计算与资产/消耗品建档统一以 `order_items` 净额（实付分摊 − 明细级退款）为唯一真相源。同时合并支付按 `(space_id, channel_account_id, external_payment_no)` 建唯一索引并原地复用 `payment.id`，无外部支付单号的线下消费强制要求确定性或显式 `idempotency_key`；每次增改同一 `payment_id` 下的订单或明细时，在事务内按全部关联订单重算平台优惠与运费分摊，若汇总与支付实付额不一致仍允许入库但自动标记 `reconcile_status = 'needs_review'`。

## Considered Options

- **在 `orders` 层记分类，仅在混合订单时额外挂接拆分表**：拒绝。所有汇总、报销校验与退款回退都必须维护双路径 SQL 逻辑，极易产生重复计数或明细与主表金额漂移。
- **金额不平直接拒绝写入（强校验拦截）**：拒绝。真实电商合并支付（如多店铺凑单满减、后补商品明细）与 AI Agent 增量记账场景下，订单明细经常晚于支付流水补齐；强拦截会破坏记账体验，改为允许落库并自动进入待核对队列更稳妥。
- **引入强复式记账引擎并要求账户余额实时对平**：拒绝。本项目定位为「收支与资产台账」，个人与家庭日常记账往往存在未录入的历史余额或现金零头，仅保留两层账户字典与可选余额校准快照即可满足分析需求。

## Consequences

- 所有订单写入入口都必须在同一 D1 事务内保证至少存在 1 条 `order_item`，并在同一 `payment_id` 增改子订单或明细时重算全部兄弟订单的分摊金额（无明细时允许估算并标记 `is_estimated = 1`）。
- 合并支付幂等 upsert 命中已有记录时严禁删旧插新，必须原地复用 `payment.id`，防止 `orders.payment_id` 外键悬空；无外部支付单号记录强制写入非空 `idempotency_key`，规避 SQLite 中 `NULL != NULL` 导致的重复入账。
- 退款精确落到 `order_items` 后，系统可确定性判断关联的已打款 **Reimbursement** 是否发生超额报销并自动流转至 `over_reimbursed`。
