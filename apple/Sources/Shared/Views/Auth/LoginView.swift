import SwiftUI

public struct LoginView: View {
  @Bindable public var authStore: AuthSessionStore
  @FocusState private var focusedField: Field?

  private enum Field: Hashable {
    case serverURL
    case username
    case password
    case secondFactor
  }

  public init(authStore: AuthSessionStore) {
    self.authStore = authStore
  }

  public var body: some View {
    ScrollView {
      VStack(spacing: DesignTokens.Spacing.xl) {
        Spacer(minLength: 32)
        brandHeader

        if let notice = authStore.signedOutNotice, !notice.isEmpty {
          LedgerBanner(
            tone: .warning,
            icon: "exclamationmark.shield",
            title: "会话状态提示",
            detail: notice
          )
        }

        LedgerCard(topAccent: DesignTokens.brand, padding: DesignTokens.Spacing.xl) {
          VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
            fieldBlock(label: "自建服务器地址（HTTPS）") {
              TextField("https://ledger.example.com", text: $authStore.serverURLInput)
                .textFieldStyle(.plain)
                .textContentType(.URL)
                .ledgerURLKeyboard()
                .focused($focusedField, equals: .serverURL)
                .onChange(of: authStore.serverURLInput) { _, newValue in
                  // P0-3: Changing server URL immediately clears password & TOTP so secrets never leak across origins.
                  authStore.handleServerURLInputChanged(newValue)
                }
                .ledgerInputFieldStyle()
            }

            fieldBlock(label: "用户名") {
              TextField("输入用户名", text: $authStore.usernameInput)
                .textFieldStyle(.plain)
                .textContentType(.username)
                .ledgerUsernameKeyboard()
                .focused($focusedField, equals: .username)
                .ledgerInputFieldStyle()
            }

            fieldBlock(label: "密码") {
              SecureField("输入登录密码（至少 12 位）", text: $authStore.passwordInput)
                .textFieldStyle(.plain)
                .textContentType(.password)
                .focused($focusedField, equals: .password)
                .onSubmit {
                  if !authStore.requiresTotpChallenge {
                    submit()
                  } else {
                    focusedField = .secondFactor
                  }
                }
                .ledgerInputFieldStyle()
            }

            if authStore.requiresTotpChallenge {
              secondFactorSection
                .transition(.opacity.combined(with: .move(edge: .top)))
            } else {
              DisclosureGroup("提前填写两步验证码（可选）") {
                secondFactorSection
                  .padding(.top, DesignTokens.Spacing.sm)
              }
              .font(LedgerFont.secondary)
              .foregroundStyle(DesignTokens.textSecondary)
            }

            if let errorMessage = authStore.loginErrorMessage, !errorMessage.isEmpty {
              LedgerBanner(
                tone: authStore.requiresTotpChallenge ? .info : .danger,
                icon: authStore.requiresTotpChallenge ? "lock.shield" : "exclamationmark.triangle.fill",
                title: authStore.requiresTotpChallenge ? "需要两步验证" : "登录未成功",
                detail: errorMessage
              )
            }

            Button {
              submit()
            } label: {
              HStack(spacing: DesignTokens.Spacing.sm) {
                if authStore.isSubmittingLogin {
                  ProgressView()
                    .controlSize(.small)
                    .tint(DesignTokens.textOnFill)
                }
                Text(authStore.requiresTotpChallenge ? "验证并登录" : "登录")
              }
              .frame(maxWidth: .infinity)
            }
            .buttonStyle(LedgerPrimaryButtonStyle())
            .disabled(authStore.isSubmittingLogin)
            .padding(.top, DesignTokens.Spacing.xs)
          }
        }

        VStack(spacing: DesignTokens.Spacing.xs) {
          Text("原生直登使用独立的 ldg_app_ 设备令牌（30 天滑动 / 90 天绝对上限），仅存本机钥匙串。")
            .font(LedgerFont.meta)
            .foregroundStyle(DesignTokens.textTertiary)
            .multilineTextAlignment(.center)
          Text("首次建库初始化、受邀注册、修改密码与 PAT 管理请在网页端完成。")
            .font(LedgerFont.meta)
            .foregroundStyle(DesignTokens.textTertiary)
            .multilineTextAlignment(.center)
        }
        .padding(.horizontal, DesignTokens.Spacing.md)

        Spacer(minLength: 24)
      }
      .frame(maxWidth: 440)
      .padding(.horizontal, DesignTokens.Spacing.lg)
      .frame(maxWidth: .infinity)
    }
    .ledgerCanvasBackground()
    .animation(.easeInOut(duration: 0.2), value: authStore.requiresTotpChallenge)
    .onChange(of: authStore.requiresTotpChallenge) { _, needsTotp in
      if needsTotp {
        focusedField = .secondFactor
      }
    }
  }

  private var brandHeader: some View {
    VStack(spacing: DesignTokens.Spacing.sm) {
      RoundedRectangle(cornerRadius: 16, style: .continuous)
        .fill(DesignTokens.brandFill)
        .frame(width: 56, height: 56)
        .overlay(
          Image(systemName: "chart.bar.doc.horizontal")
            .font(.system(size: 26, weight: .semibold))
            .foregroundStyle(DesignTokens.textOnFill)
        )
      Text("Ledger")
        .font(LedgerFont.pageTitle)
        .foregroundStyle(DesignTokens.textPrimary)
      Text("个人与家庭收支台账")
        .font(LedgerFont.secondary)
        .foregroundStyle(DesignTokens.textSecondary)
    }
  }

  private var secondFactorSection: some View {
    VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
      HStack {
        Text(authStore.useRecoveryCode ? "一次性恢复码" : "6 位两步验证码（TOTP）")
          .font(LedgerFont.secondary.weight(.medium))
          .foregroundStyle(DesignTokens.textSecondary)
        Spacer()
        Button(authStore.useRecoveryCode ? "改用 6 位动态码" : "改用一次性恢复码") {
          authStore.useRecoveryCode.toggle()
          authStore.secondFactorInput = ""
          focusedField = .secondFactor
        }
        .font(LedgerFont.meta.weight(.semibold))
        .foregroundStyle(DesignTokens.brand)
        .buttonStyle(.plain)
      }

      TextField(
        authStore.useRecoveryCode ? "XXXX-XXXX-XXXX" : "输入 6 位数字",
        text: $authStore.secondFactorInput
      )
      .textFieldStyle(.plain)
      .font(LedgerFont.body.monospacedDigit())
      .textContentType(.oneTimeCode)
      .ledgerUsernameKeyboard()
      .focused($focusedField, equals: .secondFactor)
      .onSubmit { submit() }
      .ledgerInputFieldStyle()
    }
  }

  private func fieldBlock<Content: View>(label: String, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(label)
        .font(LedgerFont.secondary.weight(.medium))
        .foregroundStyle(DesignTokens.textSecondary)
      content()
    }
  }

  private func submit() {
    Task {
      await authStore.login()
    }
  }
}
