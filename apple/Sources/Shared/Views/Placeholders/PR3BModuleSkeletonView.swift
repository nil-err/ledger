import SwiftUI

/// Clean, HIG-compliant entry skeletons for PR-3B modules (no dead links or blank screens).
/// Displays live server telemetry where already fetched (e.g., Review Queue counts) and provides
/// direct fallback to the Ledger Web console while PR-3B fills in full interactive views.
public struct ReviewQueueSkeletonView: View {
  @Bindable public var appModel: LedgerAppModel
  @Environment(\.openURL) private var openURL

  public init(appModel: LedgerAppModel) {
    self.appModel = appModel
  }

  public var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
        if let review = appModel.overviewStore.reviewCount {
          LedgerCard(topAccent: review.totalCount > 0 ? DesignTokens.warning : DesignTokens.success) {
            VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
              HStack {
                Text("当前空间待核对实时汇总")
                  .font(LedgerFont.sectionTitle)
                  .foregroundStyle(DesignTokens.textPrimary)
                Spacer()
                LedgerBadge(
                  "\(review.totalCount) 项",
                  tone: review.totalCount > 0 ? .warningSolid : .success,
                  monospaced: true
                )
              }

              LazyVGrid(
                columns: [GridItem(.flexible()), GridItem(.flexible())],
                spacing: DesignTokens.Spacing.sm
              ) {
                countTile("待核消费明细", review.counts.orderItems)
                countTile("缺资金账户付款", review.counts.payments)
                countTile("待核退款", review.counts.refunds)
                countTile("待核收入", review.counts.incomes)
                countTile("来源冲突", review.counts.sourceConflicts)
                countTile("报销超额预警", review.counts.reimbursements)
              }
            }
          }
        }

        PR3BModuleSkeletonView(
          title: "待核对中心",
          icon: "checklist.checked",
          description: "单手批量补账户、消费明细归类、退款匹配与来源冲突对比将在 PR-3B 接入完成。当前实时角标已与服务端同步，也可立即在网页端处理。",
          origin: appModel.authStore.activeSession?.origin
        )
      }
      .padding(DesignTokens.Spacing.lg)
      .frame(maxWidth: 820)
      .frame(maxWidth: .infinity)
    }
    .ledgerCanvasBackground()
    .navigationTitle("待核对")
    .inlineNavigationTitleStyle()
    .refreshable {
      await appModel.overviewStore.refresh(includeDictionaries: false)
    }
  }

  private func countTile(_ title: String, _ count: Int) -> some View {
    HStack {
      Text(title)
        .font(LedgerFont.secondary)
        .foregroundStyle(DesignTokens.textSecondary)
      Spacer()
      Text("\(count)")
        .font(LedgerFont.rowAmount)
        .foregroundStyle(count > 0 ? DesignTokens.warning : DesignTokens.textTertiary)
    }
    .padding(DesignTokens.Spacing.sm)
    .background(
      DesignTokens.bgSubtle,
      in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous)
    )
  }
}

public struct ItemsHubSkeletonView: View {
  @Bindable public var appModel: LedgerAppModel
  @State private var selectedSegment: Int = 0

  public init(appModel: LedgerAppModel) {
    self.appModel = appModel
  }

  public var body: some View {
    VStack(spacing: 0) {
      Picker("物品分组", selection: $selectedSegment) {
        Text("固定资产").tag(0)
        Text("日用消耗品").tag(1)
      }
      .pickerStyle(.segmented)
      .padding(.horizontal, DesignTokens.Spacing.lg)
      .padding(.vertical, DesignTokens.Spacing.sm)

      ScrollView {
        if selectedSegment == 0 {
          PR3BModuleSkeletonView(
            title: "固定资产管理",
            icon: "laptopcomputer",
            description: "净成本核算、日均持有成本、30 天保修倒计时预警、标记处置与保修卡直传将在 PR-3B 接入完成。现已在「+ 记一笔」支持购置自动建档。",
            origin: appModel.authStore.activeSession?.origin
          )
        } else {
          VStack(spacing: DesignTokens.Spacing.lg) {
            if !appModel.overviewStore.dictionaries.consumables.isEmpty {
              LedgerCard {
                VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
                  Text("当前活跃消耗品（\(appModel.overviewStore.dictionaries.consumables.count) 件）")
                    .font(LedgerFont.sectionTitle)
                    .monospacedDigit()
                  ForEach(appModel.overviewStore.dictionaries.consumables.prefix(6)) { item in
                    HStack {
                      Text(item.name)
                        .font(LedgerFont.rowTitle)
                        .foregroundStyle(DesignTokens.textPrimary)
                      Spacer()
                      LedgerBadge(
                        "未开封 \(item.unopenedStock)",
                        tone: item.lowStock == true ? .warning : .neutral,
                        monospaced: true
                      )
                    }
                  }
                }
              }
            }
            PR3BModuleSkeletonView(
              title: "日用消耗品",
              icon: "shippingbox",
              description: "一键开封/用完、预计用完日、待认领采购与库存校准将在 PR-3B 接入完成。现已在「+ 记一笔」支持消耗品购置关联入库。",
              origin: appModel.authStore.activeSession?.origin
            )
          }
        }
      }
      .padding(.horizontal, DesignTokens.Spacing.lg)
    }
    .ledgerCanvasBackground()
    .navigationTitle("物品")
    .inlineNavigationTitleStyle()
  }
}

public struct PR3BModuleSkeletonView: View {
  public let title: String
  public let icon: String
  public let description: String
  public let origin: String?

  @Environment(\.openURL) private var openURL

  public init(title: String, icon: String, description: String, origin: String?) {
    self.title = title
    self.icon = icon
    self.description = description
    self.origin = origin
  }

  public var body: some View {
    LedgerCard {
      VStack(spacing: DesignTokens.Spacing.md) {
        ContentUnavailableView {
          Label(title, systemImage: icon)
        } description: {
          Text(description)
        } actions: {
          if let origin, let url = URL(string: origin) {
            Button("在网页端打开") {
              openURL(url)
            }
            .buttonStyle(LedgerSecondaryButtonStyle())
          }
        }
        .padding(.vertical, DesignTokens.Spacing.md)
      }
    }
  }
}
