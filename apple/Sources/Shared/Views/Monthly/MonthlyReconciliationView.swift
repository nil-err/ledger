import SwiftUI

public struct MonthlyReconciliationView: View {
  @Bindable public var appModel: LedgerAppModel

  @State private var isEvidenceSheetPresented = false
  @State private var isSnapshotSheetPresented = false
  @State private var pendingConfirmSnapshot: MonthlyConfirmSnapshot?
  @State private var showUnassigned = false
  @State private var showRefunds = false
  @State private var showSourceChanges = false

  public init(appModel: LedgerAppModel) {
    self.appModel = appModel
  }

  private var store: MonthlyStore { appModel.monthlyStore }

  private var spaceTimezone: String {
    appModel.authStore.activeSession?.activeSpace?.timezone ?? "Asia/Shanghai"
  }

  public var body: some View {
    ZStack(alignment: .top) {
      ScrollView {
        VStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
          monthHeaderBar

          if let changed = store.previewChangedNotice, !changed.isEmpty {
            LedgerBanner(
              tone: .warning,
              icon: "arrow.triangle.2.circlepath.circle.fill",
              title: "账本数据在确认前发生了变化（已自动刷新）",
              detail: changed
            )
          }

          if let confirmed = store.lastConfirmedBanner, !confirmed.isEmpty {
            LedgerBanner(
              tone: .success,
              icon: "checkmark.seal.fill",
              title: "月度对账已保存",
              detail: confirmed
            )
          }

          if let draftFailure = store.evidenceDraftLoadState.failureReason {
            LedgerBanner(
              tone: .danger,
              icon: "exclamationmark.octagon.fill",
              title: "月度凭证草稿加载失败（已禁止保存以防覆盖服务端已有草稿）",
              detail: draftFailure,
              actionTitle: "重试加载"
            ) {
              Task { await store.loadCurrentMonth() }
            }
          } else if let error = store.errorMessage, !error.isEmpty {
            LedgerBanner(
              tone: .danger,
              icon: "exclamationmark.triangle.fill",
              title: "对账加载或保存提示",
              detail: error,
              actionTitle: "重试"
            ) {
              Task { await store.loadCurrentMonth() }
            }
          }

          if store.hasUnpreviewedEdits {
            LedgerBanner(
              tone: .warning,
              icon: "slider.horizontal.3",
              title: "凭证编辑尚未重新计算预览",
              detail: "请先重新生成实时对账预览，确认差异无误后再保存月度快照。",
              actionTitle: "重新预览"
            ) {
              Task { _ = await store.refreshPreviewWithCurrentEvidence() }
            }
          } else if let draft = store.evidenceDraft {
            LedgerBanner(
              tone: .info,
              icon: "doc.text.fill",
              title: "已载入本空间月度凭证草稿",
              detail: "包含 \(draft.sources.count) 条来源控制数与 \(draft.statements.count) 张银行卡对账单凭证（更新于 \(draft.updatedAt.prefix(16).replacingOccurrences(of: "T", with: " "))）。"
            )
          }

          if store.isLoading && store.preview == nil {
            VStack(spacing: DesignTokens.Spacing.md) {
              LedgerSkeletonBlock(height: 112)
              LedgerSkeletonBlock(height: 160)
              LedgerSkeletonBlock(height: 160)
            }
          } else if let preview = store.preview {
            summarySection(preview: preview)
            sourcesCoverageSection(sources: preview.after.sources)
            bankBalancesSection(balances: preview.after.balances)
            auxiliaryDisclosures(report: preview.after)
            confirmSection(preview: preview)
            versionsSection
          } else {
            LedgerCard {
              VStack(spacing: DesignTokens.Spacing.md) {
                Image(systemName: "calendar.badge.checkmark")
                  .font(.largeTitle)
                  .foregroundStyle(DesignTokens.textTertiary)
                Text("暂无月度对账数据")
                  .font(LedgerFont.sectionTitle)
                  .foregroundStyle(DesignTokens.textPrimary)
                Text("切换月份或点击刷新以拉取本空间实时月度对账预览。")
                  .font(LedgerFont.secondary)
                  .foregroundStyle(DesignTokens.textSecondary)
                Button("重新加载") {
                  Task { await store.loadCurrentMonth() }
                }
                .buttonStyle(LedgerPrimaryButtonStyle())
              }
              .frame(maxWidth: .infinity)
              .padding(.vertical, DesignTokens.Spacing.xl)
            }
          }
        }
        .padding(DesignTokens.Spacing.lg)
      }
      .refreshable {
        await store.loadCurrentMonth()
      }

      LedgerTopProgressBar(isActive: store.isLoading || store.isSubmitting)
    }
    .ledgerCanvasBackground()
    .navigationTitle("月度对账")
    .inlineNavigationTitleStyle()
    .task(id: appModel.authStore.activeSession?.activeSpaceID) {
      store.ensureDefaultMonth()
      if store.preview == nil {
        await store.loadCurrentMonth()
      }
    }
    .onChange(of: appModel.modalResetGeneration) { _, _ in
      isEvidenceSheetPresented = false
      isSnapshotSheetPresented = false
      pendingConfirmSnapshot = nil
    }
    .onChange(of: appModel.authStore.shouldObscureContent) { _, obscured in
      if obscured {
        isEvidenceSheetPresented = false
        isSnapshotSheetPresented = false
        pendingConfirmSnapshot = nil
      }
    }
    .onChange(of: store.boundPreview?.previewHash) { _, newHash in
      // R2 P1-1: Any same-month preview refresh invalidates an open confirmation dialog & clears checkbox!
      if let snap = pendingConfirmSnapshot, snap.previewHash != newHash {
        pendingConfirmSnapshot = nil
        store.userConfirmedReview = false
      }
    }
    .onChange(of: store.selectedMonth) { _, _ in
      pendingConfirmSnapshot = nil
    }
    .sheet(isPresented: $isEvidenceSheetPresented) {
      if store.evidenceDraftLoadState.isLoaded,
         let scope = appModel.authStore.currentScope,
         let spaceID = appModel.authStore.activeSession?.activeSpaceID {
        MonthlyEvidenceSheet(
          appModel: appModel,
          boundScope: scope,
          boundSpaceID: spaceID,
          boundMonth: store.selectedMonth
        )
        .ledgerPrivacyProtected(authStore: appModel.authStore)
      }
    }
    .sheet(isPresented: $isSnapshotSheetPresented) {
      if let snapshot = store.selectedHistorySnapshot {
        MonthlySnapshotReadOnlySheet(snapshot: snapshot)
          .ledgerPrivacyProtected(authStore: appModel.authStore)
      }
    }
    .confirmationDialog(
      "确认保存 \(pendingConfirmSnapshot?.month ?? store.selectedMonth) 月度对账快照？",
      isPresented: Binding(
        get: { pendingConfirmSnapshot != nil },
        set: { if !$0 { pendingConfirmSnapshot = nil } }
      ),
      titleVisibility: .visible
    ) {
      if let snap = pendingConfirmSnapshot,
         store.isConfirmableForCurrentMonth,
         store.userConfirmedReview,
         store.boundPreview?.month == snap.month,
         store.boundPreview?.previewHash == snap.previewHash,
         appModel.authStore.isCurrentScope(snap.scope),
         appModel.authStore.activeSession?.activeSpaceID == snap.spaceID {
        Button("确认并保存版本 v\(nextVersionNumber)") {
          pendingConfirmSnapshot = nil
          Task {
            if let confirmed = await store.confirmSnapshot(snap) {
              appModel.showToast(
                "已确认月度对账 v\(confirmed.version)",
                forScope: snap.scope,
                spaceID: snap.spaceID
              )
            }
          }
        }
      }
      Button("取消", role: .cancel) {
        pendingConfirmSnapshot = nil
      }
    } message: {
      if let snap = pendingConfirmSnapshot,
         let preview = store.preview,
         preview.after.month == snap.month,
         preview.previewHash == snap.previewHash {
        Text("净支出 \(MoneyFormatter.format(preview.after.totalNetExpenseBaseCents, currency: preview.after.baseCurrency))，净收入 \(MoneyFormatter.format(preview.after.totalIncomeBaseCents, currency: preview.after.baseCurrency))（摘要 \(String(snap.previewHash.prefix(12)))）。若确认期间账本有变动，系统将拒绝旧快照并自动刷新供你重新核对。")
      }
    }
  }

  private var nextVersionNumber: Int {
    (store.versions.map(\.version).max() ?? 0) + 1
  }

  // MARK: - Month Header

  private var monthHeaderBar: some View {
    LedgerCard {
      HStack(spacing: DesignTokens.Spacing.md) {
        Button {
          Task { await store.shiftMonth(delta: -1) }
        } label: {
          Image(systemName: "chevron.left")
            .frame(width: 28, height: 28)
        }
        .buttonStyle(LedgerSecondaryButtonStyle())
        .disabled(store.isLoading || store.isSubmitting)
        .accessibilityLabel("上个月")

        VStack(alignment: .leading, spacing: 2) {
          Text(store.selectedMonth.isEmpty ? SpaceDateHelper.currentMonth(now: store.clock(), timezoneIdentifier: spaceTimezone) : store.selectedMonth)
            .font(LedgerFont.pageTitle.monospacedDigit())
            .foregroundStyle(DesignTokens.textPrimary)
          Text("按空间时区 \(spaceTimezone) 统计")
            .font(LedgerFont.meta)
            .foregroundStyle(DesignTokens.textTertiary)
        }

        Button {
          Task { await store.shiftMonth(delta: 1) }
        } label: {
          Image(systemName: "chevron.right")
            .frame(width: 28, height: 28)
        }
        .buttonStyle(LedgerSecondaryButtonStyle())
        .disabled(store.isLoading || store.isSubmitting)
        .accessibilityLabel("下个月")

        Spacer()

        Button {
          guard store.evidenceDraftLoadState.isLoaded else { return }
          isEvidenceSheetPresented = true
        } label: {
          Label("对账凭证", systemImage: "doc.badge.plus")
        }
        .buttonStyle(LedgerSecondaryButtonStyle())
        .disabled(store.isSubmitting || !store.evidenceDraftLoadState.isLoaded)
      }
    }
  }

  // MARK: - Summary

  private func summarySection(preview: MonthlyPreviewResponse) -> some View {
    let report = preview.after
    let latestVersion = preview.before?.version
    return VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
      HStack {
        Text("对账概览")
          .font(LedgerFont.sectionTitle)
          .foregroundStyle(DesignTokens.textPrimary)
        Spacer()
        if let latestVersion {
          LedgerBadge("已确认 v\(latestVersion)", tone: .success, monospaced: true)
        } else {
          LedgerBadge("预览中 · 尚未锁定版本", tone: .info)
        }
      }

      LazyVGrid(
        columns: [GridItem(.adaptive(minimum: 150), spacing: DesignTokens.Spacing.md)],
        spacing: DesignTokens.Spacing.md
      ) {
        statusCard(
          title: "钱包覆盖",
          isOK: report.walletCovered,
          okText: "已覆盖",
          warnText: "待补齐",
          detail: "\(report.sources.count) 个来源账单"
        )
        statusCard(
          title: "待核交易",
          isOK: !report.pending,
          okText: "已清零",
          warnText: "存在待核",
          detail: report.pending ? "请先到「待核对」清理异常项" : "当月无未处理待核交易"
        )
        statusCard(
          title: "银行凭证",
          isOK: report.bankBalanced,
          okText: "已核平",
          warnText: "待核平",
          detail: "\(report.balances.count) 张银行卡账户"
        )
      }

      LazyVGrid(
        columns: [GridItem(.adaptive(minimum: 220), spacing: DesignTokens.Spacing.md)],
        spacing: DesignTokens.Spacing.md
      ) {
        let deltaSuffix: String = {
          guard let delta = preview.expenseDeltaBaseCents, let prevVersion = preview.before?.version else {
            return "本空间月度净支出（扣除退款与报销抵扣）"
          }
          if delta == 0 {
            return "较 v\(prevVersion) 无变动"
          }
          return "较 v\(prevVersion) 变动 \(MoneyFormatter.format(delta, currency: report.baseCurrency, signed: true))"
        }()
        LedgerMetricCard(
          title: "本月净支出",
          value: MoneyFormatter.format(report.totalNetExpenseBaseCents, currency: report.baseCurrency),
          subtitle: deltaSuffix,
          valueColor: DesignTokens.textPrimary,
          topAccent: DesignTokens.brand,
          isHero: true
        )
        LedgerMetricCard(
          title: "本月总收入",
          value: MoneyFormatter.format(report.totalIncomeBaseCents, currency: report.baseCurrency),
          subtitle: "不含转账与退款冲减",
          valueColor: DesignTokens.success,
          topAccent: DesignTokens.success,
          isHero: true
        )
      }
    }
  }

  private func statusCard(
    title: String,
    isOK: Bool,
    okText: String,
    warnText: String,
    detail: String
  ) -> some View {
    LedgerCard(topAccent: isOK ? DesignTokens.success : DesignTokens.warning) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.xs) {
        HStack {
          Text(title)
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textSecondary)
          Spacer()
          LedgerBadge(isOK ? okText : warnText, tone: isOK ? .success : .warningSolid)
        }
        Text(detail)
          .font(LedgerFont.meta)
          .foregroundStyle(DesignTokens.textTertiary)
          .lineLimit(2)
      }
    }
  }

  // MARK: - Sources Coverage

  private func sourcesCoverageSection(sources: [MonthlySourceCoverageDTO]) -> some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        HStack {
          Text("钱包与来源覆盖（\(sources.count)）")
            .font(LedgerFont.sectionTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          Button("录入来源凭证") {
            guard store.evidenceDraftLoadState.isLoaded else { return }
            isEvidenceSheetPresented = true
          }
          .font(LedgerFont.secondary.weight(.semibold))
          .foregroundStyle(DesignTokens.brand)
          .buttonStyle(.plain)
          .disabled(!store.evidenceDraftLoadState.isLoaded || store.isSubmitting)
        }

        if sources.isEmpty {
          Text("本月尚未识别到导入账单来源，可在「账单导入」导入或点击右上角手动录入来源控制数。")
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textTertiary)
        } else {
          VStack(spacing: DesignTokens.Spacing.sm) {
            ForEach(sources) { src in
              VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline) {
                  Text("\(src.platformDisplayLabel) · \(src.sourceLayer.label)")
                    .font(LedgerFont.rowTitle)
                    .foregroundStyle(DesignTokens.textPrimary)
                  Spacer()
                  LedgerBadge(
                    src.covered ? "已核平" : "未核平",
                    tone: src.covered ? .success : .warningSolid
                  )
                }

                HStack {
                  Text("来源账户：\(src.sourceAccountID)")
                    .font(LedgerFont.meta)
                    .foregroundStyle(DesignTokens.textSecondary)
                  Spacer()
                  Text(MoneyFormatter.format(src.amountCents, currency: src.currency))
                    .font(LedgerFont.rowAmount)
                    .foregroundStyle(DesignTokens.textPrimary)
                }

                HStack(spacing: DesignTokens.Spacing.md) {
                  Text("总计 \(src.count) 笔")
                  Text("已处理 \(src.processed)")
                  if src.pending > 0 {
                    Text("待核 \(src.pending)")
                      .foregroundStyle(DesignTokens.warning)
                  }
                  if src.conflicts > 0 {
                    Text("冲突 \(src.conflicts)")
                      .foregroundStyle(DesignTokens.danger)
                  }
                }
                .font(LedgerFont.monoMeta)
                .foregroundStyle(DesignTokens.textTertiary)

                if let control = src.control {
                  HStack {
                    Text("凭证控制数：\(control.count) 笔 / \(MoneyFormatter.format(control.amountCents, currency: src.currency))（\(control.reference)）")
                      .font(LedgerFont.monoMeta)
                      .foregroundStyle(DesignTokens.textSecondary)
                    Spacer()
                    if let diff = src.differenceCents {
                      Text("差额 \(MoneyFormatter.format(diff, currency: src.currency, signed: true))")
                        .font(LedgerFont.monoMeta.weight(.semibold))
                        .foregroundStyle(diff == 0 ? DesignTokens.success : DesignTokens.danger)
                    }
                  }
                }
              }
              .padding(DesignTokens.Spacing.sm)
              .background(
                DesignTokens.bgSubtle,
                in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous)
              )
            }
          }
        }
      }
    }
  }

  // MARK: - Bank Balances

  private func bankBalancesSection(balances: [MonthlyBankBalanceDTO]) -> some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        HStack {
          Text("银行账户余额对账（\(balances.count)）")
            .font(LedgerFont.sectionTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          Button("录入银行账单凭证") {
            guard store.evidenceDraftLoadState.isLoaded else { return }
            isEvidenceSheetPresented = true
          }
          .font(LedgerFont.secondary.weight(.semibold))
          .foregroundStyle(DesignTokens.brand)
          .buttonStyle(.plain)
          .disabled(!store.evidenceDraftLoadState.isLoaded || store.isSubmitting)
        }

        if balances.isEmpty {
          Text("本空间暂无银行卡账户。")
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textTertiary)
        } else {
          VStack(spacing: DesignTokens.Spacing.sm) {
            ForEach(balances) { card in
              VStack(alignment: .leading, spacing: 6) {
                HStack {
                  Text(card.displayTitle)
                    .font(LedgerFont.rowTitle)
                    .foregroundStyle(DesignTokens.textPrimary)
                  Spacer()
                  LedgerBadge(
                    card.balanced ? "已核平" : (card.statement == nil ? "未填凭证" : "有差额"),
                    tone: card.balanced ? .success : (card.statement == nil ? .neutral : .warningSolid)
                  )
                }

                HStack(spacing: DesignTokens.Spacing.lg) {
                  miniAmount(label: "账本支出", cents: card.debitCents, currency: card.currency)
                  miniAmount(label: "账本收入", cents: card.creditCents, currency: card.currency)
                  miniAmount(label: "净变动", cents: card.movementCents, currency: card.currency, signed: true)
                }

                if let stmt = card.statement {
                  VStack(alignment: .leading, spacing: 3) {
                    Text("对账单凭证：\(stmt.reference)")
                      .font(LedgerFont.meta.weight(.medium))
                      .foregroundStyle(DesignTokens.textSecondary)
                    HStack(spacing: DesignTokens.Spacing.md) {
                      Text("期初 \(MoneyFormatter.format(stmt.openingCents, currency: card.currency))")
                      Text("期末 \(MoneyFormatter.format(stmt.closingCents, currency: card.currency))")
                      if let diff = card.differenceCents {
                        Text("差额 \(MoneyFormatter.format(diff, currency: card.currency, signed: true))")
                          .foregroundStyle(diff == 0 ? DesignTokens.success : DesignTokens.danger)
                          .fontWeight(.semibold)
                      }
                    }
                    .font(LedgerFont.monoMeta)
                    .foregroundStyle(DesignTokens.textTertiary)
                  }
                }
              }
              .padding(DesignTokens.Spacing.sm)
              .background(
                DesignTokens.bgSubtle,
                in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous)
              )
            }
          }
        }
      }
    }
  }

  private func miniAmount(label: String, cents: Int64, currency: String, signed: Bool = false) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(label)
        .font(LedgerFont.meta)
        .foregroundStyle(DesignTokens.textTertiary)
      Text(MoneyFormatter.format(cents, currency: currency, signed: signed))
        .font(LedgerFont.monoMeta.weight(.semibold))
        .foregroundStyle(DesignTokens.textPrimary)
    }
  }

  // MARK: - Unassigned / Refunds / Source Changes

  private func auxiliaryDisclosures(report: MonthlyReportDTO) -> some View {
    VStack(spacing: DesignTokens.Spacing.md) {
      if !report.unassigned.isEmpty {
        LedgerCard {
          DisclosureGroup(isExpanded: $showUnassigned) {
            VStack(spacing: DesignTokens.Spacing.xs) {
              ForEach(report.unassigned) { flow in
                HStack {
                  Text(flow.accountID ?? "未归属账户")
                    .font(LedgerFont.secondary)
                    .foregroundStyle(DesignTokens.textPrimary)
                  Spacer()
                  Text("借 \(MoneyFormatter.format(flow.debitCents, currency: flow.currency)) · 贷 \(MoneyFormatter.format(flow.creditCents, currency: flow.currency))")
                    .font(LedgerFont.monoMeta)
                    .foregroundStyle(DesignTokens.textSecondary)
                }
              }
            }
            .padding(.top, DesignTokens.Spacing.sm)
          } label: {
            HStack {
              Text("未分配银行流水（\(report.unassigned.count)）")
                .font(LedgerFont.rowTitle)
                .foregroundStyle(DesignTokens.textPrimary)
              LedgerBadge("需关注", tone: .warningSolid)
            }
          }
        }
      }

      if !report.refunds.isEmpty {
        LedgerCard {
          DisclosureGroup(isExpanded: $showRefunds) {
            VStack(spacing: DesignTokens.Spacing.xs) {
              ForEach(report.refunds) { refund in
                HStack {
                  VStack(alignment: .leading, spacing: 2) {
                    Text("退款日期 \(refund.refundedOn)")
                      .font(LedgerFont.secondary)
                      .foregroundStyle(DesignTokens.textPrimary)
                    Text("匹配：\(refund.matchStatus) · 核对：\(refund.reconcileStatus)")
                      .font(LedgerFont.meta)
                      .foregroundStyle(DesignTokens.textTertiary)
                  }
                  Spacer()
                  Text(MoneyFormatter.format(refund.principalBaseCents, currency: report.baseCurrency))
                    .font(LedgerFont.rowAmount)
                    .foregroundStyle(DesignTokens.Domain.refund)
                }
              }
            }
            .padding(.top, DesignTokens.Spacing.sm)
          } label: {
            Text("本月退款明细（\(report.refunds.count)）")
              .font(LedgerFont.rowTitle)
              .foregroundStyle(DesignTokens.textPrimary)
          }
        }
      }

      if !report.sourceChanges.isEmpty {
        LedgerCard {
          DisclosureGroup(isExpanded: $showSourceChanges) {
            VStack(spacing: DesignTokens.Spacing.xs) {
              ForEach(report.sourceChanges) { change in
                HStack {
                  Text(change.disposition)
                    .font(LedgerFont.monoMeta.weight(.semibold))
                    .foregroundStyle(DesignTokens.textPrimary)
                  Spacer()
                  Text(change.dispositionReason ?? "来源变更")
                    .font(LedgerFont.meta)
                    .foregroundStyle(DesignTokens.textSecondary)
                }
              }
            }
            .padding(.top, DesignTokens.Spacing.sm)
          } label: {
            Text("账单来源变更记录（\(report.sourceChanges.count)）")
              .font(LedgerFont.rowTitle)
              .foregroundStyle(DesignTokens.textPrimary)
          }
        }
      }
    }
  }

  // MARK: - Confirm Action Card

  private func confirmSection(preview: MonthlyPreviewResponse) -> some View {
    LedgerCard(topAccent: DesignTokens.brand) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        HStack {
          Text("确认月度对账快照")
            .font(LedgerFont.sectionTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          Text("摘要 \(String(preview.previewHash.prefix(12)))")
            .font(LedgerFont.monoCode)
            .foregroundStyle(DesignTokens.textTertiary)
        }

        Text("确认后服务端将校验摘要哈希；若期间发生新记账、导入或核对改动，将返回冲突并自动刷新最新预览，不会盲目覆盖。")
          .font(LedgerFont.secondary)
          .foregroundStyle(DesignTokens.textSecondary)

        Toggle(isOn: Binding(
          get: { store.userConfirmedReview },
          set: { store.userConfirmedReview = $0 }
        )) {
          Text("我已核对 \(preview.after.month) 净支出、来源覆盖与银行余额明细")
            .font(LedgerFont.body)
            .foregroundStyle(DesignTokens.textPrimary)
        }
        .tint(DesignTokens.brand)

        HStack {
          Button("编辑/预览凭证") {
            guard store.evidenceDraftLoadState.isLoaded else { return }
            isEvidenceSheetPresented = true
          }
          .buttonStyle(LedgerSecondaryButtonStyle())
          .disabled(!store.evidenceDraftLoadState.isLoaded || store.isSubmitting)

          Spacer()

          Button {
            guard store.userConfirmedReview,
                  store.isConfirmableForCurrentMonth,
                  let bp = store.boundPreview,
                  bp.month == store.selectedMonth,
                  !bp.previewHash.isEmpty,
                  let scope = appModel.authStore.currentScope,
                  let spaceID = appModel.authStore.activeSession?.activeSpaceID,
                  bp.spaceID == spaceID
            else { return }
            pendingConfirmSnapshot = MonthlyConfirmSnapshot(
              scope: scope,
              spaceID: spaceID,
              month: bp.month,
              previewHash: bp.previewHash
            )
          } label: {
            if store.isSubmitting {
              ProgressView().controlSize(.small)
            } else {
              Text("确认并保存 v\(nextVersionNumber)")
            }
          }
          .buttonStyle(LedgerPrimaryButtonStyle())
          .disabled(!store.userConfirmedReview || !store.isConfirmableForCurrentMonth || store.isSubmitting)
        }
      }
    }
  }

  // MARK: - Confirmed Version History

  private var versionsSection: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        Text("已确认版本历史（\(store.versions.count)）")
          .font(LedgerFont.sectionTitle)
          .foregroundStyle(DesignTokens.textPrimary)

        if store.versions.isEmpty {
          Text("本月尚未保存已确认版本。")
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textTertiary)
        } else {
          VStack(spacing: DesignTokens.Spacing.sm) {
            ForEach(store.versions) { ver in
              HStack {
                VStack(alignment: .leading, spacing: 2) {
                  HStack(spacing: DesignTokens.Spacing.xs) {
                    LedgerBadge("v\(ver.version)", tone: .brand, monospaced: true)
                    Text(ver.confirmedByName ?? ver.confirmedBy)
                      .font(LedgerFont.rowTitle)
                      .foregroundStyle(DesignTokens.textPrimary)
                  }
                  Text("\(ver.confirmedAt.prefix(19).replacingOccurrences(of: "T", with: " ")) · \(ver.previewHash.prefix(12))")
                    .font(LedgerFont.monoMeta)
                    .foregroundStyle(DesignTokens.textTertiary)
                }
                Spacer()
                Button("查看快照") {
                  Task {
                    await store.loadHistorySnapshot(version: ver.version)
                    if store.selectedHistorySnapshot != nil {
                      isSnapshotSheetPresented = true
                    }
                  }
                }
                .buttonStyle(LedgerSecondaryButtonStyle())
              }
              .padding(DesignTokens.Spacing.sm)
              .background(
                DesignTokens.bgSubtle,
                in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous)
              )
            }
          }
        }
      }
    }
  }
}

// MARK: - Read-only Snapshot Sheet

private struct MonthlySnapshotReadOnlySheet: View {
  let snapshot: MonthlySnapshotDTO
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
          LedgerCard(topAccent: DesignTokens.brand) {
            VStack(alignment: .leading, spacing: DesignTokens.Spacing.xs) {
              HStack {
                LedgerBadge("历史只读快照 v\(snapshot.version)", tone: .brand, monospaced: true)
                Spacer()
                Text(snapshot.confirmedAt.prefix(19).replacingOccurrences(of: "T", with: " "))
                  .font(LedgerFont.monoMeta)
                  .foregroundStyle(DesignTokens.textTertiary)
              }
              Text("确认人：\(snapshot.confirmedByName ?? snapshot.confirmedBy)")
                .font(LedgerFont.secondary)
                .foregroundStyle(DesignTokens.textSecondary)
              Text("摘要哈希：\(snapshot.previewHash)")
                .font(LedgerFont.monoCode)
                .foregroundStyle(DesignTokens.textTertiary)
            }
          }

          HStack(spacing: DesignTokens.Spacing.md) {
            LedgerMetricCard(
              title: "快照净支出",
              value: MoneyFormatter.format(snapshot.report.totalNetExpenseBaseCents, currency: snapshot.report.baseCurrency),
              subtitle: snapshot.report.month
            )
            LedgerMetricCard(
              title: "快照总收入",
              value: MoneyFormatter.format(snapshot.report.totalIncomeBaseCents, currency: snapshot.report.baseCurrency),
              subtitle: snapshot.report.baseCurrency,
              valueColor: DesignTokens.success
            )
          }

          LedgerCard {
            VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
              Text("核对状态")
                .font(LedgerFont.sectionTitle)
                .foregroundStyle(DesignTokens.textPrimary)
              HStack(spacing: DesignTokens.Spacing.sm) {
                LedgerBadge(snapshot.report.walletCovered ? "钱包已覆盖" : "钱包未覆盖", tone: snapshot.report.walletCovered ? .success : .warningSolid)
                LedgerBadge(snapshot.report.pending ? "存在待核" : "待核已清零", tone: snapshot.report.pending ? .warningSolid : .success)
                LedgerBadge(snapshot.report.bankBalanced ? "银行已核平" : "银行未核平", tone: snapshot.report.bankBalanced ? .success : .warningSolid)
              }
            }
          }
        }
        .padding(DesignTokens.Spacing.lg)
      }
      .ledgerCanvasBackground()
      .navigationTitle("\(snapshot.report.month) 快照 v\(snapshot.version)")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("关闭") { dismiss() }
        }
      }
    }
    #if os(macOS)
    .frame(minWidth: 520, minHeight: 420)
    #else
    .presentationDetents([.large])
    #endif
  }
}
