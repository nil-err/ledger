import SwiftUI

public struct LedgerItemDetailView: View {
  public let authStore: AuthSessionStore
  public let spaceID: String
  public let item: LedgerItemDTO

  public init(authStore: AuthSessionStore, spaceID: String, item: LedgerItemDTO) {
    self.authStore = authStore
    self.spaceID = spaceID
    self.item = item
  }

  public var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
        headerCard
        amountBreakdownCard
        if let legs = item.paymentLegs, !legs.isEmpty {
          paymentLegsCard(legs)
        }
        if !item.refunds.isEmpty {
          refundsCard
        }
        metadataCard
        AttachmentSectionView(
          authStore: authStore,
          spaceID: spaceID,
          targetType: .payment,
          targetID: item.paymentID,
          sectionTitle: "关联付款小票与发票"
        )
      }
      .padding(DesignTokens.Spacing.lg)
      .frame(maxWidth: 820)
      .frame(maxWidth: .infinity)
    }
    .ledgerCanvasBackground()
    .navigationTitle("流水详情")
    .inlineNavigationTitleStyle()
  }

  private var headerCard: some View {
    LedgerCard(topAccent: item.accountingType == .assetPurchase ? DesignTokens.Domain.asset : DesignTokens.brand) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        HStack(alignment: .top) {
          VStack(alignment: .leading, spacing: 4) {
            Text(item.title)
              .font(LedgerFont.pageTitle)
              .foregroundStyle(DesignTokens.textPrimary)
              .textSelection(.enabled)
            if item.merchantName != item.title {
              Text(item.merchantName)
                .font(LedgerFont.secondary)
                .foregroundStyle(DesignTokens.textSecondary)
                .textSelection(.enabled)
            }
          }
          Spacer()
          VStack(alignment: .trailing, spacing: 4) {
            Text(MoneyFormatter.format(item.netBaseCents, currency: item.baseCurrency))
              .font(LedgerFont.heroAmount)
              .foregroundStyle(DesignTokens.textPrimary)
              .textSelection(.enabled)
            if item.allocatedBaseCents != item.netBaseCents {
              Text("分摊实付 \(MoneyFormatter.format(item.allocatedBaseCents, currency: item.baseCurrency))")
                .font(LedgerFont.monoMeta)
                .foregroundStyle(DesignTokens.textTertiary)
            }
          }
        }

        HStack(spacing: DesignTokens.Spacing.sm) {
          if item.reconcileStatus == .needsReview {
            LedgerBadge("待核对", tone: .warning)
          } else {
            LedgerBadge("已核对", tone: .success)
          }
          LedgerBadge(
            item.accountingType.label,
            tone: item.accountingType == .assetPurchase ? .asset : .brand
          )
          if item.allocationFrozen {
            LedgerBadge("分摊已冻结", tone: .neutral)
          }
          if item.isEstimated {
            LedgerBadge("估算金额", tone: .warning)
          }
        }
      }
    }
  }

  private var amountBreakdownCard: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        Text("金额构成（整数分精确核算）")
          .font(LedgerFont.sectionTitle)
          .foregroundStyle(DesignTokens.textPrimary)

        VStack(spacing: DesignTokens.Spacing.sm) {
          factRow("商品原价", MoneyFormatter.format(item.grossOrderCents, currency: item.orderCurrency), mono: true)
          if item.allocatedDiscountCents != 0 {
            factRow("分摊优惠", "-\(MoneyFormatter.format(item.allocatedDiscountCents, currency: item.orderCurrency))", mono: true)
          }
          if item.allocatedShippingCents != 0 {
            factRow("分摊运费", MoneyFormatter.format(item.allocatedShippingCents, currency: item.orderCurrency), mono: true)
          }
          factRow("分摊实付（本位币）", MoneyFormatter.format(item.allocatedBaseCents, currency: item.baseCurrency), mono: true)
          if item.refundedPrincipalBaseCents != 0 {
            factRow(
              "累计退款本金",
              "-\(MoneyFormatter.format(item.refundedPrincipalBaseCents, currency: item.baseCurrency))",
              valueColor: DesignTokens.Domain.refund,
              mono: true
            )
          }
          if item.reimbursementDeductionBaseCents != 0 {
            factRow(
              "报销抵扣",
              "-\(MoneyFormatter.format(item.reimbursementDeductionBaseCents, currency: item.baseCurrency))",
              valueColor: DesignTokens.success,
              mono: true
            )
          }
          Divider().overlay(DesignTokens.borderSubtle)
          factRow(
            "最终净支出",
            MoneyFormatter.format(item.netBaseCents, currency: item.baseCurrency),
            valueColor: DesignTokens.textPrimary,
            mono: true,
            emphasized: true
          )
        }
      }
    }
  }

  private func paymentLegsCard(_ legs: [PaymentLegDTO]) -> some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        Text("支付构成（Payment Legs）")
          .font(LedgerFont.sectionTitle)
          .foregroundStyle(DesignTokens.textPrimary)

        ForEach(legs) { leg in
          HStack {
            VStack(alignment: .leading, spacing: 2) {
              Text(leg.legTypeLabel)
                .font(LedgerFont.rowTitle)
                .foregroundStyle(DesignTokens.textPrimary)
              if let label = leg.label, !label.isEmpty {
                Text(label)
                  .font(LedgerFont.meta)
                  .foregroundStyle(DesignTokens.textTertiary)
              }
            }
            Spacer()
            Text(MoneyFormatter.format(leg.amountCents, currency: item.paymentCurrency))
              .font(LedgerFont.rowAmount)
              .foregroundStyle(DesignTokens.textPrimary)
          }
        }
      }
    }
  }

  private var refundsCard: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        Text("关联退款（\(item.refunds.count) 笔）")
          .font(LedgerFont.sectionTitle)
          .foregroundStyle(DesignTokens.textPrimary)
        ForEach(item.refunds) { refund in
          HStack {
            VStack(alignment: .leading, spacing: 2) {
              Text(refund.refundedOn)
                .font(LedgerFont.monoMeta)
                .foregroundStyle(DesignTokens.textSecondary)
              if let note = refund.note, !note.isEmpty {
                Text(note)
                  .font(LedgerFont.secondary)
                  .foregroundStyle(DesignTokens.textTertiary)
              }
            }
            Spacer()
            Text("+\(MoneyFormatter.format(refund.principalBaseCents, currency: item.baseCurrency))")
              .font(LedgerFont.rowAmount)
              .foregroundStyle(DesignTokens.Domain.refund)
          }
        }
      }
    }
  }

  private var metadataCard: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        Text("交易信息")
          .font(LedgerFont.sectionTitle)
          .foregroundStyle(DesignTokens.textPrimary)
          .padding(.bottom, 4)
        factRow("消费日期", item.paidOn, mono: true)
        factRow("支出分类", item.categoryDisplayPath)
        factRow("资金账户", item.fundingAccountName ?? "暂未指定（待补）")
        if let channel = item.channelAccountName, !channel.isEmpty {
          factRow("支付渠道", channel)
        }
        if let role = item.settlementRole {
          factRow("结算关系", role.label)
        }
        if let payer = item.payerDisplayName, !payer.isEmpty {
          factRow("付款人", payer)
        }
        if item.quantity > 1 {
          factRow("数量", "\(item.quantity)", mono: true)
        }
        if let note = item.note, !note.isEmpty {
          factRow("备注", note)
        }
        if let externalOrder = item.order.externalOrderNo, !externalOrder.isEmpty {
          factRow("外部订单号", externalOrder, mono: true)
        }
      }
    }
  }

  private func factRow(
    _ label: String,
    _ value: String,
    valueColor: Color = DesignTokens.textPrimary,
    mono: Bool = false,
    emphasized: Bool = false
  ) -> some View {
    HStack(alignment: .firstTextBaseline) {
      Text(label)
        .font(LedgerFont.secondary)
        .foregroundStyle(DesignTokens.textSecondary)
      Spacer()
      Text(value)
        .font(emphasized ? LedgerFont.rowAmount : (mono ? LedgerFont.body.monospacedDigit() : LedgerFont.body))
        .foregroundStyle(valueColor)
        .textSelection(.enabled)
        .multilineTextAlignment(.trailing)
    }
  }
}
