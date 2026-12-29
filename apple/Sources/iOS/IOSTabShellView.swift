import SwiftUI

public struct IOSTabShellView: View {
  @Bindable public var appModel: LedgerAppModel
  @State private var selectedTab: Tab = .overview
  @State private var morePath: [MoreDestination] = []

  public enum Tab: Hashable {
    case overview
    case review
    case items
    case more
  }

  public enum MoreDestination: Hashable {
    case imports
    case monthly
    case reimbursements
    case settings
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
        ReviewQueueView(appModel: appModel) {
          morePath = [.reimbursements]
          selectedTab = .more
        }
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
      .badge(appModel.liveReviewBadgeCount)
      .tag(Tab.review)

      NavigationStack {
        ItemsHubView(appModel: appModel)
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

      NavigationStack(path: $morePath) {
        IOSMoreHubView(appModel: appModel)
          .navigationDestination(for: MoreDestination.self) { destination in
            switch destination {
            case .imports:
              ImportsView(appModel: appModel)
                .navigationBarTitleDisplayMode(.inline)
            case .monthly:
              MonthlyReconciliationView(appModel: appModel)
                .navigationBarTitleDisplayMode(.inline)
            case .reimbursements:
              ReimbursementsView(appModel: appModel)
                .navigationBarTitleDisplayMode(.inline)
            case .settings:
              SettingsView(appModel: appModel)
                .navigationBarTitleDisplayMode(.inline)
            }
          }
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
        Label("更多", systemImage: "ellipsis.circle")
      }
      .tag(Tab.more)
    }
    .tint(DesignTokens.brand)
    .onChange(of: appModel.modalResetGeneration) { _, _ in
      morePath.removeAll()
    }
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

      Section("财务闭环") {
        NavigationLink(value: IOSTabShellView.MoreDestination.imports) {
          Label("账单导入", systemImage: "tray.and.arrow.down")
        }

        NavigationLink(value: IOSTabShellView.MoreDestination.monthly) {
          Label("月度对账", systemImage: "calendar.badge.checkmark")
        }

        NavigationLink(value: IOSTabShellView.MoreDestination.reimbursements) {
          Label("报销管理", systemImage: "doc.text.magnifyingglass")
        }
      }

      Section("账户与本机设置") {
        NavigationLink(value: IOSTabShellView.MoreDestination.settings) {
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
