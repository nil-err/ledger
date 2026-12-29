import SwiftUI

/// iOS Tab 3 hub combining Fixed Assets and Daily Consumables via native segmented picker.
public struct ItemsHubView: View {
  @Bindable public var appModel: LedgerAppModel
  @State private var selectedSegment: Segment = .fixedAssets

  public enum Segment: Int, CaseIterable, Identifiable {
    case fixedAssets = 0
    case consumables = 1

    public var id: Int { rawValue }
    public var title: String {
      switch self {
      case .fixedAssets: return "固定资产"
      case .consumables: return "日用消耗品"
      }
    }
  }

  public init(appModel: LedgerAppModel) {
    self.appModel = appModel
  }

  public var body: some View {
    VStack(spacing: 0) {
      Picker("物品分组", selection: $selectedSegment) {
        ForEach(Segment.allCases) { seg in
          Text(seg.title).tag(seg)
        }
      }
      .pickerStyle(.segmented)
      .padding(.horizontal, DesignTokens.Spacing.lg)
      .padding(.vertical, DesignTokens.Spacing.sm)
      .background(DesignTokens.bgCanvas)

      Group {
        switch selectedSegment {
        case .fixedAssets:
          FixedAssetsListView(appModel: appModel, embedsOwnTitle: false)
        case .consumables:
          ConsumablesListView(appModel: appModel, embedsOwnTitle: false)
        }
      }
    }
    .ledgerCanvasBackground()
    .navigationTitle("物品")
    .inlineNavigationTitleStyle()
  }
}
