import SwiftUI

public struct SpacePickerMenu: View {
  @Bindable public var authStore: AuthSessionStore

  public init(authStore: AuthSessionStore) {
    self.authStore = authStore
  }

  public var body: some View {
    if let session = authStore.activeSession, let active = session.activeSpace {
      Menu {
        ForEach(session.spaces) { space in
          Button {
            Task { await authStore.selectSpace(space.id) }
          } label: {
            HStack {
              Label(
                "\(space.name) (\(space.baseCurrency))",
                systemImage: space.kind == .household ? "house" : "person"
              )
              if space.id == active.id {
                Image(systemName: "checkmark")
              }
            }
          }
        }
      } label: {
        HStack(spacing: 5) {
          Image(systemName: active.kind == .household ? "house.fill" : "person.fill")
            .font(.caption.weight(.semibold))
            .foregroundStyle(DesignTokens.brand)
          Text(active.name)
            .font(LedgerFont.rowTitle)
            .foregroundStyle(DesignTokens.textPrimary)
            .lineLimit(1)
          Image(systemName: "chevron.down")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(DesignTokens.textTertiary)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
          DesignTokens.bgSubtle,
          in: Capsule()
        )
      }
      .menuStyle(.button)
      .buttonStyle(.plain)
      .accessibilityLabel("切换空间，当前为 \(active.name)")
    }
  }
}
