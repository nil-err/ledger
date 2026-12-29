import SwiftUI

public struct MacSplitShellView: View {
  @Bindable public var appModel: LedgerAppModel

  public init(appModel: LedgerAppModel) {
    self.appModel = appModel
  }

  public var body: some View {
    NavigationSplitView {
      List(selection: $appModel.selectedMacSection) {
        Section("账本") {
          sidebarRow(.overview)
          sidebarRow(.reviewQueue, badgeCount: appModel.overviewStore.reviewBadgeCount, isWarning: true)
          sidebarRow(.monthly)
          sidebarRow(.imports)
        }

        Section("物品") {
          sidebarRow(.fixedAssets)
          sidebarRow(.consumables)
        }

        Section("管理") {
          sidebarRow(.reimbursements)
          sidebarRow(.settings)
        }
      }
      .listStyle(.sidebar)
      .navigationSplitViewColumnWidth(min: 200, ideal: 224, max: 260)
    } detail: {
      NavigationStack {
        detailContent
      }
      .toolbar {
        ToolbarItem(placement: .navigation) {
          SpacePickerMenu(authStore: appModel.authStore)
        }
        ToolbarItemGroup(placement: .primaryAction) {
          if appModel.outboxCoordinator.unfinishedCount > 0 {
            Button {
              appModel.isOutboxSheetPresented = true
            } label: {
              HStack(spacing: 4) {
                Image(systemName: "tray.full.fill")
                Text("\(appModel.outboxCoordinator.unfinishedCount)")
                  .monospacedDigit()
              }
              .foregroundStyle(DesignTokens.warning)
            }
            .help("查看未提交本地草稿")
          }

          Button {
            Task { await appModel.overviewStore.refresh(includeDictionaries: false) }
          } label: {
            Image(systemName: "arrow.clockwise")
          }
          .help("刷新当前视图 (⌘R)")

          Button {
            appModel.openQuickRecord()
          } label: {
            Label("记一笔", systemImage: "plus")
          }
          .buttonStyle(.borderedProminent)
          .tint(DesignTokens.brandFill)
          .help("随手记一笔 (⌘N)")
        }
      }
    }
  }

  @ViewBuilder
  private var detailContent: some View {
    switch appModel.selectedMacSection {
    case .overview:
      OverviewView(appModel: appModel) {
        appModel.selectedMacSection = .reviewQueue
      }
      .navigationTitle("总览")
    case .reviewQueue:
      ReviewQueueSkeletonView(appModel: appModel)
    case .fixedAssets:
      ScrollView {
        PR3BModuleSkeletonView(
          title: "固定资产管理",
          icon: "laptopcomputer",
          description: "净成本、日均持有成本、30 天保修倒计时预警与处置联动将在 PR-3B 接入完成。现已在「+ 记一笔」支持固定资产自动建档。",
          origin: appModel.authStore.activeSession?.origin
        )
        .padding(DesignTokens.Spacing.lg)
      }
      .ledgerCanvasBackground()
      .navigationTitle("固定资产")
    case .consumables:
      ScrollView {
        PR3BModuleSkeletonView(
          title: "日用消耗品",
          icon: "shippingbox",
          description: "一键开封/用完、预计用完日与待认领采购将在 PR-3B 接入完成。现已在「+ 记一笔」支持消耗品关联购置。",
          origin: appModel.authStore.activeSession?.origin
        )
        .padding(DesignTokens.Spacing.lg)
      }
      .ledgerCanvasBackground()
      .navigationTitle("日用消耗品")
    case .imports:
      ScrollView {
        PR3BModuleSkeletonView(
          title: "账单导入与本人确认入账",
          icon: "tray.and.arrow.down",
          description: "支持拖拽或选择微信 XLSX、支付宝 CSV、银行 CSV、加密 ZIP 本机离线解密与本人确认正式入账，将在 PR-3B 接入完成。",
          origin: appModel.authStore.activeSession?.origin
        )
        .padding(DesignTokens.Spacing.lg)
      }
      .ledgerCanvasBackground()
      .navigationTitle("账单导入")
    case .monthly:
      ScrollView {
        PR3BModuleSkeletonView(
          title: "月度对账",
          icon: "calendar.badge.checkmark",
          description: "自动载入凭证草稿、三项核对状态卡与银行卡余额核平将在 PR-3B 接入完成。",
          origin: appModel.authStore.activeSession?.origin
        )
        .padding(DesignTokens.Spacing.lg)
      }
      .ledgerCanvasBackground()
      .navigationTitle("月度对账")
    case .reimbursements:
      ScrollView {
        PR3BModuleSkeletonView(
          title: "报销管理",
          icon: "doc.text.magnifyingglass",
          description: "报销申报、实收打款与超额现金退回管理将在 PR-3B 接入完成。",
          origin: appModel.authStore.activeSession?.origin
        )
        .padding(DesignTokens.Spacing.lg)
      }
      .ledgerCanvasBackground()
      .navigationTitle("报销")
    case .settings:
      SettingsView(appModel: appModel)
    }
  }

  private func sidebarRow(_ section: AppNavigationSection, badgeCount: Int = 0, isWarning: Bool = false) -> some View {
    HStack {
      Label(section.title, systemImage: section.iconName)
      Spacer()
      if badgeCount > 0 {
        LedgerBadge("\(badgeCount)", tone: isWarning ? .warningSolid : .neutral, monospaced: true)
      }
    }
    .tag(section)
  }
}
