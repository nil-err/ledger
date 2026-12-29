import SwiftUI

public struct IOSTabShellView: View {
  @Bindable public var appModel: LedgerAppModel
  @State private var selectedTab: Tab = .overview

  public enum Tab: Hashable {
    case overview
    case review
    case items
    case more
  }

  public init(appModel: LedgerAppModel) {
    self.appModel = appModel
  }

  public var body: some View {
    TabView(selection: $selectedTab) {
      NavigationStack {
        OverviewView(appModel: appModel) {
          selectedTab = .review
        }
        .navigationTitle("总览")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .topBarLeading) {
            SpacePickerMenu(authStore: appModel.authStore)
          }
          ToolbarItem(placement: .topBarTrailing) {
            quickRecordToolbarButton
          }
        }
      }
      .tabItem {
        Label("总览", systemImage: "chart.bar.xaxis")
      }
      .tag(Tab.overview)

      NavigationStack {
        ReviewQueueSkeletonView(appModel: appModel)
          .toolbar {
            ToolbarItem(placement: .topBarLeading) {
              SpacePickerMenu(authStore: appModel.authStore)
            }
            ToolbarItem(placement: .topBarTrailing) {
              quickRecordToolbarButton
            }
          }
      }
      .tabItem {
        Label("待核对", systemImage: "checklist.checked")
      }
      .badge(appModel.overviewStore.reviewBadgeCount)
      .tag(Tab.review)

      NavigationStack {
        ItemsHubSkeletonView(appModel: appModel)
          .toolbar {
            ToolbarItem(placement: .topBarLeading) {
              SpacePickerMenu(authStore: appModel.authStore)
            }
            ToolbarItem(placement: .topBarTrailing) {
              quickRecordToolbarButton
            }
          }
      }
      .tabItem {
        Label("物品", systemImage: "shippingbox")
      }
      .tag(Tab.items)

      NavigationStack {
        IOSMoreHubView(appModel: appModel)
          .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
              quickRecordToolbarButton
            }
          }
      }
      .tabItem {
        Label("更多", systemImage: "ellipsis.circle")
      }
      .tag(Tab.more)
    }
    .tint(DesignTokens.brand)
  }

  private var quickRecordToolbarButton: some View {
    Button {
      appModel.openQuickRecord()
    } label: {
      Image(systemName: "plus")
        .font(.body.weight(.semibold))
        .foregroundStyle(DesignTokens.brand)
    }
    .accessibilityLabel("记一笔")
  }
}

private struct IOSMoreHubView: View {
  @Bindable var appModel: LedgerAppModel

  var body: some View {
    List {
      if let session = appModel.authStore.activeSession {
        Section {
          HStack(spacing: DesignTokens.Spacing.md) {
            Circle()
              .fill(DesignTokens.brandSoft)
              .frame(width: 40, height: 40)
              .overlay(
                Text(String(session.user.displayName.prefix(1)).uppercased())
                  .font(LedgerFont.sectionTitle)
                  .foregroundStyle(DesignTokens.brand)
              )
            VStack(alignment: .leading, spacing: 2) {
              Text(session.user.displayName)
                .font(LedgerFont.rowTitle)
                .foregroundStyle(DesignTokens.textPrimary)
              Text(session.activeSpace?.name ?? session.origin)
                .font(LedgerFont.meta)
                .foregroundStyle(DesignTokens.textSecondary)
            }
          }
          .padding(.vertical, 4)
        }
      }

      Section("离线记账") {
        Button {
          appModel.isOutboxSheetPresented = true
        } label: {
          HStack {
            Label("未提交草稿队列", systemImage: "tray.full")
              .foregroundStyle(DesignTokens.textPrimary)
            Spacer()
            if appModel.outboxCoordinator.unfinishedCount > 0 {
              LedgerBadge("\(appModel.outboxCoordinator.unfinishedCount)", tone: .warningSolid, monospaced: true)
            }
          }
        }
      }

      Section("财务模块（PR-3B 接续完善）") {
        NavigationLink {
          ScrollView {
            PR3BModuleSkeletonView(
              title: "账单导入与本人确认入账",
              icon: "tray.and.arrow.down",
              description: "支持微信 XLSX、支付宝 CSV、银行 CSV 与加密 ZIP 本机离线解密解析（密码绝不上传服务端）及本人一键确认正式入账，将在 PR-3B 接入完成。",
              origin: appModel.authStore.activeSession?.origin
            )
            .padding(DesignTokens.Spacing.lg)
          }
          .ledgerCanvasBackground()
          .navigationTitle("账单导入")
          .navigationBarTitleDisplayMode(.inline)
        } label: {
          Label("账单导入", systemImage: "tray.and.arrow.down")
        }

        NavigationLink {
          ScrollView {
            PR3BModuleSkeletonView(
              title: "月度对账",
              icon: "calendar.badge.checkmark",
              description: "钱包覆盖、待核交易、银行凭证自动载入与版本化月报快照确认，将在 PR-3B 接入完成。",
              origin: appModel.authStore.activeSession?.origin
            )
            .padding(DesignTokens.Spacing.lg)
          }
          .ledgerCanvasBackground()
          .navigationTitle("月度对账")
          .navigationBarTitleDisplayMode(.inline)
        } label: {
          Label("月度对账", systemImage: "calendar.badge.checkmark")
        }

        NavigationLink {
          ScrollView {
            PR3BModuleSkeletonView(
              title: "报销管理",
              icon: "doc.text.magnifyingglass",
              description: "报销单列表、实收打款登记、超额退款现金退回与发票预览，将在 PR-3B 接入完成。",
              origin: appModel.authStore.activeSession?.origin
            )
            .padding(DesignTokens.Spacing.lg)
          }
          .ledgerCanvasBackground()
          .navigationTitle("报销")
          .navigationBarTitleDisplayMode(.inline)
        } label: {
          Label("报销管理", systemImage: "doc.text.magnifyingglass")
        }
      }

      Section("账户与本机设置") {
        NavigationLink {
          SettingsView(appModel: appModel)
        } label: {
          Label("设置与安全中心", systemImage: "gearshape")
        }
      }
    }
    .scrollContentBackground(.hidden)
    .ledgerCanvasBackground()
    .navigationTitle("更多")
    .navigationBarTitleDisplayMode(.inline)
  }
}
