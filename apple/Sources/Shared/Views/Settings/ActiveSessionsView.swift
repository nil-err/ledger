import SwiftUI

public struct ActiveSessionsView: View {
  @Bindable public var appModel: LedgerAppModel

  @State private var pendingRevokeTarget: SessionSummaryDTO?
  @State private var isConfirmingRevokeAll = false

  public init(appModel: LedgerAppModel) {
    self.appModel = appModel
  }

  private var authStore: AuthSessionStore { appModel.authStore }

  public var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
        reauthStatusBanner

        if let error = authStore.sessionsErrorMessage, !error.isEmpty {
          LedgerBanner(tone: .danger, icon: "exclamationmark.triangle.fill", title: "操作提示", detail: error)
        }

        LedgerCard {
          VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
            HStack {
              Text("活跃设备与会话（\(authStore.activeSessions.count)）")
                .font(LedgerFont.sectionTitle)
                .monospacedDigit()
                .foregroundStyle(DesignTokens.textPrimary)
              Spacer()
              if authStore.isLoadingSessions {
                ProgressView().controlSize(.small)
              }
              Button("退出全部设备", role: .destructive) {
                isConfirmingRevokeAll = true
              }
              .font(LedgerFont.meta.weight(.semibold))
              .foregroundStyle(DesignTokens.danger)
              .buttonStyle(.plain)
            }

            if authStore.activeSessions.isEmpty && !authStore.isLoadingSessions {
              Text("暂无活跃会话记录。")
                .font(LedgerFont.secondary)
                .foregroundStyle(DesignTokens.textTertiary)
            } else {
              ForEach(authStore.activeSessions) { session in
                sessionRow(session)
                if session.id != authStore.activeSessions.last?.id {
                  Divider().overlay(DesignTokens.borderSubtle)
                }
              }
            }
          }
        }
      }
      .padding(DesignTokens.Spacing.lg)
      .frame(maxWidth: 760)
      .frame(maxWidth: .infinity)
    }
    .ledgerCanvasBackground()
    .navigationTitle("活跃设备与会话")
    .inlineNavigationTitleStyle()
    .task {
      await authStore.loadActiveSessions()
    }
    .refreshable {
      await authStore.loadActiveSessions()
    }
    .confirmationDialog(
      "确认踢出该设备？",
      isPresented: Binding(
        get: { pendingRevokeTarget != nil },
        set: { if !$0 { pendingRevokeTarget = nil } }
      ),
      titleVisibility: .visible
    ) {
      if let target = pendingRevokeTarget {
        Button("立即踢出「\(target.displayTitle)」", role: .destructive) {
          Task {
            let ok = await authStore.revokeSession(target)
            if ok {
              appModel.showToast("已撤销设备「\(target.displayTitle)」的登录会话。")
            }
            pendingRevokeTarget = nil
          }
        }
      }
      Button("取消", role: .cancel) { pendingRevokeTarget = nil }
    } message: {
      if let target = pendingRevokeTarget {
        Text("将立即吊销「\(target.displayTitle)」的访问令牌，该设备需重新登录（操作受 10 分钟密码复验保护）。")
      }
    }
    .confirmationDialog(
      "确认退出全部设备？",
      isPresented: $isConfirmingRevokeAll,
      titleVisibility: .visible
    ) {
      Button("退出全部设备（含当前设备）", role: .destructive) {
        Task { await authStore.requestLogout(isRevokeAll: true) }
      }
      Button("取消", role: .cancel) {}
    } message: {
      Text("将递增账户令牌版本并立即吊销所有 Web、iOS、macOS 及 OAuth 会话（受 10 分钟密码复验保护；若当前有未提交草稿会继续向你确认去留）。")
    }
  }

  @ViewBuilder
  private var reauthStatusBanner: some View {
    let rem = authStore.reauthRemainingSeconds()
    if rem > 0 {
      LedgerBanner(
        tone: .success,
        icon: "checkmark.shield.fill",
        title: "安全复验有效 · 剩余 \(SpaceDateHelper.formatCountdown(seconds: rem))",
        detail: "10 分钟窗口内踢出其他设备或全端登出无需重复输入密码。"
      )
    } else {
      LedgerBanner(
        tone: .info,
        icon: "lock.shield",
        title: "修改安全设置或踢出他人设备需验证密码",
        detail: "触发时将原地弹出 10 分钟安全复验窗，验证通过后自动续跑原操作。"
      )
    }
  }

  private func sessionRow(_ session: SessionSummaryDTO) -> some View {
    HStack(alignment: .center, spacing: DesignTokens.Spacing.md) {
      Image(systemName: session.platformIconName)
        .font(.title3)
        .foregroundStyle(session.isCurrent ? DesignTokens.brand : DesignTokens.textSecondary)
        .frame(width: 28)

      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: DesignTokens.Spacing.sm) {
          Text(session.displayTitle)
            .font(LedgerFont.rowTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          if session.isCurrent {
            LedgerBadge("当前设备", tone: .brand)
          }
          LedgerBadge(session.sessionKind == "mobile" ? "原生" : "Web", tone: .neutral)
        }

        let lastSeenText = SpaceDateHelper.parseISO8601(session.lastSeenAt)
          .map { SpaceDateHelper.formatShortDateTime($0) } ?? "—"
        let createdText = SpaceDateHelper.parseISO8601(session.createdAt)
          .map { SpaceDateHelper.formatShortDate($0) } ?? "—"
        let expText = SpaceDateHelper.parseISO8601(session.expiresAt)
          .map { SpaceDateHelper.formatShortDate($0) } ?? "—"
        let absText = SpaceDateHelper.parseISO8601(session.absoluteExpiresAt)
          .map { SpaceDateHelper.formatShortDate($0) }

        Text("上次活跃 \(lastSeenText) · 登录于 \(createdText) · 到期 \(expText)\(absText.map { "（上限 \($0)）" } ?? "")")
          .font(LedgerFont.monoMeta)
          .foregroundStyle(DesignTokens.textTertiary)
      }

      Spacer()

      if !session.isCurrent && session.sessionKind == "mobile" {
        Button("踢出") {
          pendingRevokeTarget = session
        }
        .buttonStyle(LedgerSecondaryButtonStyle())
      } else if !session.isCurrent && session.sessionKind == "web" {
        Text("网页端可踢")
          .font(LedgerFont.meta)
          .foregroundStyle(DesignTokens.textTertiary)
      }
    }
    .padding(.vertical, 4)
  }
}
