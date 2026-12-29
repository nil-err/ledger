import SwiftUI

public struct SettingsView: View {
  @Bindable public var appModel: LedgerAppModel

  @AppStorage("appearance.mode") private var appearanceModeRaw: String = AppearanceMode.system.rawValue
  @AppStorage("settings.privacyMaskEnabled") private var privacyMaskEnabled: Bool = PrivacyMaskPolicy.defaultPrivacyMaskEnabled
  @AppStorage("security.biometricLockEnabled") private var biometricLockEnabled: Bool = false
  @AppStorage("security.biometricLockTimeout") private var biometricLockTimeoutRaw: Int = BiometricLockTimeout.oneMinute.rawValue

  @Environment(\.openURL) private var openURL
  @State private var cacheSizeBytes: Int64 = 0
  @State private var isClearingCache = false

  public init(appModel: LedgerAppModel) {
    self.appModel = appModel
  }

  private var authStore: AuthSessionStore { appModel.authStore }
  private var appearanceBinding: Binding<AppearanceMode> {
    Binding(
      get: { AppearanceMode(rawValue: appearanceModeRaw) ?? .system },
      set: { appearanceModeRaw = $0.rawValue }
    )
  }
  private var timeoutBinding: Binding<BiometricLockTimeout> {
    Binding(
      get: { BiometricLockTimeout(rawValue: biometricLockTimeoutRaw) ?? .oneMinute },
      set: { biometricLockTimeoutRaw = $0.rawValue }
    )
  }

  public var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
        if let session = authStore.activeSession {
          accountSummaryCard(session)
        }

        appearanceAndPrivacyCard
        securityCenterCard
        cacheAndOutboxCard
        webFallbackAndLogoutCard
      }
      .padding(DesignTokens.Spacing.lg)
      .frame(maxWidth: 760)
      .frame(maxWidth: .infinity)
    }
    .ledgerCanvasBackground()
    .navigationTitle("设置与安全中心")
    .inlineNavigationTitleStyle()
    .task {
      await refreshCacheSize()
    }
    .confirmationDialog(
      "存在未提交的本地记账草稿",
      isPresented: Binding(
        get: { authStore.pendingLogoutConfirmation != nil && !authStore.isLockedByBiometrics },
        set: { isPresented in
          if !isPresented {
            authStore.cancelPendingLogout()
          }
        }
      ),
      presenting: authStore.isLockedByBiometrics ? nil : authStore.pendingLogoutConfirmation
    ) { confirm in
      // P1-2: Capture immutable `confirm` snapshot (preserving `isRevokeAll` and `scope`) before SwiftUI clears binding!
      Button("保留 \(confirm.pendingCount) 笔草稿（待本人下次重登重试）") {
        Task { await authStore.confirmLogout(confirmation: confirm, draftDisposition: .keepLocalDrafts) }
      }
      Button("连同 \(confirm.pendingCount) 笔本地草稿一并销毁", role: .destructive) {
        Task { await authStore.confirmLogout(confirmation: confirm, draftDisposition: .destroyLocalDrafts) }
      }
      Button("取消", role: .cancel) {
        authStore.cancelPendingLogout(confirmationID: confirm.id)
      }
    } message: { confirm in
      Text("当前账号仍有 \(confirm.pendingCount) 笔未提交至服务端的离线草稿。选择保留后，切换其他账号登录时完全不可见；选择销毁将永久删除本机草稿及暂存小票。")
    }
  }

  private func accountSummaryCard(_ session: ActiveSession) -> some View {
    LedgerCard(topAccent: DesignTokens.brand) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        HStack {
          VStack(alignment: .leading, spacing: 4) {
            Text(session.user.displayName)
              .font(LedgerFont.sectionTitle)
              .foregroundStyle(DesignTokens.textPrimary)
            Text(session.origin)
              .font(LedgerFont.monoMeta)
              .foregroundStyle(DesignTokens.textSecondary)
          }
          Spacer()
          LedgerBadge(session.totpEnabled ? "2FA 已启用" : "2FA 未启用", tone: session.totpEnabled ? .success : .neutral)
        }

        Divider().overlay(DesignTokens.borderSubtle)

        HStack {
          Text("会话滑动到期：\(SpaceDateHelper.formatShortDate(session.expiresAt))")
          Spacer()
          Text("90 天绝对上限：\(SpaceDateHelper.formatShortDate(session.absoluteExpiresAt))")
        }
        .font(LedgerFont.monoMeta)
        .foregroundStyle(DesignTokens.textTertiary)
      }
    }
  }

  private var appearanceAndPrivacyCard: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        Text("外观与本机隐私")
          .font(LedgerFont.sectionTitle)
          .foregroundStyle(DesignTokens.textPrimary)

        VStack(alignment: .leading, spacing: 6) {
          Text("外观主题")
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textSecondary)
          Picker("外观主题", selection: appearanceBinding) {
            ForEach(AppearanceMode.allCases) { mode in
              Text(mode.label).tag(mode)
            }
          }
          .pickerStyle(.segmented)
          .labelsHidden()
        }

        Divider().overlay(DesignTokens.borderSubtle)

        Toggle(isOn: $privacyMaskEnabled) {
          VStack(alignment: .leading, spacing: 2) {
            Text("后台隐私遮罩")
              .font(LedgerFont.rowTitle)
              .foregroundStyle(DesignTokens.textPrimary)
            #if os(iOS)
            Text("仅在应用退至后台时遮罩敏感金额，不干扰通知中心、控制中心、面容 ID 与拍照。")
              .font(LedgerFont.meta)
              .foregroundStyle(DesignTokens.textTertiary)
            #else
            Text("仅在应用隐藏（⌘H）时生效，双屏对照办公失焦时不黑屏。")
              .font(LedgerFont.meta)
              .foregroundStyle(DesignTokens.textTertiary)
            #endif
          }
        }
        .tint(DesignTokens.brandFill)

        Divider().overlay(DesignTokens.borderSubtle)

        Toggle(isOn: $biometricLockEnabled) {
          VStack(alignment: .leading, spacing: 2) {
            Text("面容 ID / 触控 ID 应用锁")
              .font(LedgerFont.rowTitle)
              .foregroundStyle(DesignTokens.textPrimary)
            Text("支持系统设备密码兜底，防止传感器异常锁死。")
              .font(LedgerFont.meta)
              .foregroundStyle(DesignTokens.textTertiary)
          }
        }
        .tint(DesignTokens.brandFill)

        if biometricLockEnabled {
          HStack {
            Text("后台自动锁定延时")
              .font(LedgerFont.secondary)
              .foregroundStyle(DesignTokens.textSecondary)
            Spacer()
            Picker("锁定延时", selection: timeoutBinding) {
              ForEach(BiometricLockTimeout.allCases) { timeout in
                Text(timeout.label).tag(timeout)
              }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(maxWidth: 220)
          }
        }
      }
    }
  }

  private var securityCenterCard: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        HStack {
          Text("安全中心与活跃设备")
            .font(LedgerFont.sectionTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          let rem = authStore.reauthRemainingSeconds()
          if rem > 0 {
            LedgerBadge("安全复验有效 · \(SpaceDateHelper.formatCountdown(seconds: rem))", tone: .success, monospaced: true)
          }
        }

        NavigationLink {
          ActiveSessionsView(appModel: appModel)
        } label: {
          HStack {
            Image(systemName: "laptopcomputer.and.iphone")
              .foregroundStyle(DesignTokens.brand)
              .frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
              Text("活跃设备与会话管理")
                .font(LedgerFont.rowTitle)
                .foregroundStyle(DesignTokens.textPrimary)
              Text("查看已登录设备、单台踢出或退出全部设备（10 分钟密码复验保护）")
                .font(LedgerFont.meta)
                .foregroundStyle(DesignTokens.textTertiary)
            }
            Spacer()
            Image(systemName: "chevron.right")
              .font(.caption.weight(.semibold))
              .foregroundStyle(DesignTokens.textTertiary)
          }
          .padding(.vertical, 4)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        Divider().overlay(DesignTokens.borderSubtle)

        Text("密码修改、两步验证（TOTP）绑定、PAT 机器令牌与空间解散等高危后台操作保留在网页端执行（机器令牌永不可提交账单入账）。")
          .font(LedgerFont.meta)
          .foregroundStyle(DesignTokens.textTertiary)
      }
    }
  }

  private var cacheAndOutboxCard: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        Text("本机存储与离线草稿")
          .font(LedgerFont.sectionTitle)
          .foregroundStyle(DesignTokens.textPrimary)

        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text("未提交离线草稿队列")
              .font(LedgerFont.rowTitle)
              .foregroundStyle(DesignTokens.textPrimary)
            Text("存放在 Application Support，按账号分区隔离")
              .font(LedgerFont.meta)
              .foregroundStyle(DesignTokens.textTertiary)
          }
          Spacer()
          if appModel.outboxCoordinator.unfinishedCount > 0 {
            LedgerBadge("\(appModel.outboxCoordinator.unfinishedCount) 笔", tone: .warningSolid, monospaced: true)
          }
          Button("查看") {
            appModel.isOutboxSheetPresented = true
          }
          .buttonStyle(LedgerSecondaryButtonStyle())
        }

        Divider().overlay(DesignTokens.borderSubtle)

        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text("只读浏览快照缓存")
              .font(LedgerFont.rowTitle)
              .foregroundStyle(DesignTokens.textPrimary)
            Text("当前占用 \(ByteCountFormatter.string(fromByteCount: cacheSizeBytes, countStyle: .file))（仅加速冷启，不影响未提交草稿）")
              .font(LedgerFont.monoMeta)
              .foregroundStyle(DesignTokens.textTertiary)
          }
          Spacer()
          Button(isClearingCache ? "清理中…" : "清空缓存") {
            Task {
              isClearingCache = true
              await authStore.clearReadOnlyCache()
              await refreshCacheSize()
              isClearingCache = false
              appModel.showToast("已清空本机只读快照与临时预览文件。")
            }
          }
          .buttonStyle(LedgerSecondaryButtonStyle())
          .disabled(isClearingCache)
        }
      }
    }
  }

  private var webFallbackAndLogoutCard: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        if let origin = authStore.activeSession?.origin, let url = URL(string: origin) {
          Button {
            openURL(url)
          } label: {
            HStack {
              Label("在浏览器中打开 Ledger 网页端", systemImage: "safari")
              Spacer()
              Image(systemName: "arrow.up.right")
                .font(.caption)
            }
          }
          .buttonStyle(LedgerSecondaryButtonStyle())
        }

        Button {
          Task { await authStore.requestLogout(isRevokeAll: false) }
        } label: {
          Text("退出当前设备登录")
            .frame(maxWidth: .infinity)
        }
        .buttonStyle(LedgerPrimaryButtonStyle(isDestructive: true))
      }
    }
  }

  private func refreshCacheSize() async {
    cacheSizeBytes = await authStore.snapshotStore.totalSizeBytes()
  }
}
