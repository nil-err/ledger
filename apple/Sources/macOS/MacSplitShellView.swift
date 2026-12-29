import SwiftUI

public struct MacSplitShellView: View {
  @Bindable public var appModel: LedgerAppModel
  @State private var isDropTargeted = false

  public init(appModel: LedgerAppModel) {
    self.appModel = appModel
  }

  public var body: some View {
    NavigationSplitView {
      List(selection: $appModel.selectedMacSection) {
        Section("账本") {
          sidebarRow(.overview)
          sidebarRow(.reviewQueue, badgeCount: appModel.liveReviewBadgeCount, isWarning: true)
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
            Task { await appModel.refreshActiveSection() }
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
    .overlay {
      if isDropTargeted {
        RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous)
          .strokeBorder(DesignTokens.brand, style: StrokeStyle(lineWidth: 2, dash: [8, 6]))
          .background(DesignTokens.brandSoft.opacity(0.35))
          .overlay {
            VStack(spacing: DesignTokens.Spacing.sm) {
              Image(systemName: "tray.and.arrow.down.fill")
                .font(.largeTitle)
                .foregroundStyle(DesignTokens.brand)
              Text("松开以在本地离线解析账单文件")
                .font(LedgerFont.sectionTitle)
                .foregroundStyle(DesignTokens.textPrimary)
              Text("支持微信 XLSX、支付宝 CSV、银行 CSV 与加密 ZIP（密码仅留内存不上传）")
                .font(LedgerFont.secondary)
                .foregroundStyle(DesignTokens.textSecondary)
            }
            .padding(DesignTokens.Spacing.xl)
            .background(DesignTokens.bgSurface, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
          }
          .padding(DesignTokens.Spacing.lg)
          .allowsHitTesting(false)
      }
    }
    .dropDestination(for: URL.self) { urls, _ in
      guard appModel.authStore.isAuthenticated,
            !appModel.authStore.shouldObscureContent,
            let first = urls.first
      else {
        return false
      }
      return appModel.handleIncomingStatementURL(first)
    } isTargeted: { targeted in
      isDropTargeted = targeted && appModel.authStore.isAuthenticated && !appModel.authStore.shouldObscureContent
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
      ReviewQueueView(appModel: appModel) {
        appModel.selectedMacSection = .reimbursements
      }
    case .fixedAssets:
      FixedAssetsListView(appModel: appModel)
    case .consumables:
      ConsumablesListView(appModel: appModel)
    case .imports:
      ImportsView(appModel: appModel)
    case .monthly:
      MonthlyReconciliationView(appModel: appModel)
    case .reimbursements:
      ReimbursementsView(appModel: appModel)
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
