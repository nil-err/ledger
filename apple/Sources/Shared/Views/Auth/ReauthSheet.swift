import SwiftUI

/// 10-minute high-risk operation Reauth Sheet (`POST /api/auth/reauth`).
/// P1-6: Bound strictly to `prompt.id` so dismissing or closing the host window always resumes the exact
/// continuation and never interferes with a newer Reauth prompt.
public struct ReauthSheet: View {
  @Bindable public var authStore: AuthSessionStore
  public let promptID: UUID
  @State private var password: String = ""
  @FocusState private var isPasswordFocused: Bool

  public init(authStore: AuthSessionStore, promptID: UUID) {
    self.authStore = authStore
    self.promptID = promptID
  }

  public var body: some View {
    NavigationStack {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
        if let prompt = authStore.reauthPrompt, prompt.id == promptID {
          LedgerBanner(
            tone: .info,
            icon: "lock.shield.fill",
            title: "高敏操作安全复验",
            detail: "\(prompt.reason)。验证后 \(prompt.windowSeconds / 60) 分钟内无需重复输入密码，不会退出当前登录。"
          )

          VStack(alignment: .leading, spacing: 6) {
            Text("当前账户密码")
              .font(LedgerFont.secondary.weight(.medium))
              .foregroundStyle(DesignTokens.textSecondary)
            SecureField("请输入当前密码", text: $password)
              .textFieldStyle(.plain)
              .textContentType(.password)
              .focused($isPasswordFocused)
              .onSubmit { submit() }
              .ledgerInputFieldStyle()
          }

          if let error = prompt.errorMessage, !error.isEmpty {
            LedgerBanner(
              tone: .danger,
              icon: "exclamationmark.triangle.fill",
              title: "验证未通过",
              detail: error
            )
          }

          HStack(spacing: DesignTokens.Spacing.md) {
            Button("取消") {
              authStore.cancelReauthPrompt(promptID: promptID)
            }
            .buttonStyle(LedgerSecondaryButtonStyle())

            Button {
              submit()
            } label: {
              HStack(spacing: DesignTokens.Spacing.sm) {
                if prompt.isSubmitting {
                  ProgressView()
                    .controlSize(.small)
                    .tint(DesignTokens.textOnFill)
                }
                Text("验证并继续")
              }
              .frame(maxWidth: .infinity)
            }
            .buttonStyle(LedgerPrimaryButtonStyle())
            .disabled(prompt.isSubmitting || password.isEmpty)
          }
        }

        Spacer(minLength: 0)
      }
      .padding(DesignTokens.Spacing.xl)
      .ledgerCanvasBackground()
      .navigationTitle("身份复验")
      .inlineNavigationTitleStyle()
      .onAppear {
        isPasswordFocused = true
      }
      .onDisappear {
        // P1-6: Guarantee continuation resolves if user closes the sheet/window via Esc or close button.
        authStore.cancelReauthPrompt(promptID: promptID)
      }
    }
    #if os(macOS)
    .frame(minWidth: 420, idealWidth: 440, minHeight: 280)
    #else
    .presentationDetents([.medium])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }

  private func submit() {
    let entered = password
    let id = promptID
    Task {
      await authStore.submitReauthPassword(entered, promptID: id)
      if authStore.reauthPrompt?.id != id {
        password = ""
      }
    }
  }
}
