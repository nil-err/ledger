import SwiftUI

public struct ReimbursementsView: View {
  @Bindable public var appModel: LedgerAppModel

  @State private var isCreateSheetPresented = false
  @FocusState private var isSearchFocused: Bool

  public init(appModel: LedgerAppModel) {
    self.appModel = appModel
  }

  private var store: ReimbursementsStore { appModel.reimbursementsStore }

  private var baseCurrency: String {
    appModel.authStore.activeSession?.activeSpace?.baseCurrency ?? "CNY"
  }

  public var body: some View {
    ZStack(alignment: .top) {
      ScrollView {
        VStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
          if let error = store.errorMessage, !error.isEmpty {
            LedgerBanner(
              tone: .danger,
              icon: "exclamationmark.triangle.fill",
              title: "报销单加载提示",
              detail: error,
              actionTitle: "重试"
            ) {
              Task { await store.refresh() }
            }
          }

          if let conflict = store.conflictNotice, !conflict.isEmpty {
            LedgerBanner(
              tone: .warning,
              icon: "arrow.triangle.2.circlepath.circle.fill",
              title: "报销单已由其他端更新",
              detail: conflict
            )
          }

          kpiStrip
          filterBar

          if store.isLoading && store.reimbursements.isEmpty {
            VStack(spacing: DesignTokens.Spacing.md) {
              LedgerSkeletonBlock(height: 88)
              LedgerSkeletonBlock(height: 88)
            }
          } else if store.filteredReimbursements.isEmpty {
            LedgerCard {
              VStack(spacing: DesignTokens.Spacing.md) {
                Image(systemName: "doc.text.magnifyingglass")
                  .font(.largeTitle)
                  .foregroundStyle(DesignTokens.textTertiary)
                Text(store.reimbursements.isEmpty ? "暂无报销单" : "当前筛选条件下无匹配报销单")
                  .font(LedgerFont.sectionTitle)
                  .foregroundStyle(DesignTokens.textPrimary)
                Text("可从垫付支出勾选条目创建报销单，并记录实收打款与发票附件。")
                  .font(LedgerFont.secondary)
                  .foregroundStyle(DesignTokens.textSecondary)
                Button {
                  isCreateSheetPresented = true
                } label: {
                  Label("新建报销单", systemImage: "plus")
                }
                .buttonStyle(LedgerPrimaryButtonStyle())
              }
              .frame(maxWidth: .infinity)
              .padding(.vertical, DesignTokens.Spacing.xl)
            }
          } else {
            LazyVStack(spacing: DesignTokens.Spacing.md) {
              ForEach(store.filteredReimbursements) { item in
                NavigationLink {
                  ReimbursementDetailView(appModel: appModel, reimbursementID: item.id)
                } label: {
                  reimbursementRowCard(item)
                }
                .buttonStyle(.plain)
              }
            }
          }
        }
        .padding(DesignTokens.Spacing.lg)
      }
      .refreshable {
        await store.refresh()
      }

      LedgerTopProgressBar(isActive: store.isLoading || store.isSubmitting)
    }
    .ledgerCanvasBackground()
    .navigationTitle("报销管理")
    .inlineNavigationTitleStyle()
    .toolbar {
      ToolbarItem(placement: .primaryAction) {
        Button {
          isCreateSheetPresented = true
        } label: {
          Label("新建报销单", systemImage: "plus")
        }
      }
    }
    .task(id: appModel.authStore.activeSession?.activeSpaceID) {
      if store.reimbursements.isEmpty {
        await store.refresh()
      }
    }
    .onChange(of: appModel.searchFocusTrigger) { _, _ in
      if appModel.selectedMacSection == .reimbursements {
        isSearchFocused = true
      }
    }
    .onChange(of: appModel.modalResetGeneration) { _, _ in
      isCreateSheetPresented = false
    }
    .onChange(of: appModel.authStore.shouldObscureContent) { _, obscured in
      if obscured {
        isCreateSheetPresented = false
      }
    }
    .sheet(isPresented: $isCreateSheetPresented) {
      if let scope = appModel.authStore.currentScope,
         let spaceID = appModel.authStore.activeSession?.activeSpaceID {
        ReimbursementFormSheet(
          appModel: appModel,
          existing: nil,
          boundScope: scope,
          boundSpaceID: spaceID
        )
        .ledgerPrivacyProtected(authStore: appModel.authStore)
      }
    }
  }

  // MARK: - KPI Strip

  private var kpiStrip: some View {
    LazyVGrid(
      columns: [GridItem(.adaptive(minimum: 180), spacing: DesignTokens.Spacing.md)],
      spacing: DesignTokens.Spacing.md
    ) {
      LedgerMetricCard(
        title: "待回款金额",
        value: MoneyFormatter.format(store.totalUnpaidBaseCents, currency: baseCurrency),
        subtitle: "草稿与已提交未结清合计",
        valueColor: store.totalUnpaidBaseCents > 0 ? DesignTokens.warning : DesignTokens.textPrimary,
        topAccent: DesignTokens.warning
      )
      LedgerMetricCard(
        title: "净已报销金额",
        value: MoneyFormatter.format(store.totalReimbursedNetBaseCents, currency: baseCurrency),
        subtitle: "已扣除超额现金退回",
        valueColor: DesignTokens.success,
        topAccent: DesignTokens.success
      )
      LedgerMetricCard(
        title: "超额 / 退款预警",
        value: "\(store.excessAlertCount) 单",
        subtitle: store.excessAlertCount > 0 ? "存在超额申领或退款后多退" : "全部报销单金额正常",
        valueColor: store.excessAlertCount > 0 ? DesignTokens.danger : DesignTokens.textPrimary,
        topAccent: store.excessAlertCount > 0 ? DesignTokens.danger : DesignTokens.brand
      )
    }
  }

  // MARK: - Filter Bar

  private var filterBar: some View {
    VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: DesignTokens.Spacing.sm) {
          filterPill(title: "全部", isSelected: store.statusFilter == nil) {
            store.statusFilter = nil
          }
          ForEach(ReimbursementStatus.allCases) { status in
            filterPill(title: status.label, isSelected: store.statusFilter == status) {
              store.statusFilter = status
            }
          }
          Divider().frame(height: 18)
          filterPill(title: "仅看超额预警", isSelected: store.excessOnly) {
            store.excessOnly.toggle()
          }
        }
      }

      HStack(spacing: DesignTokens.Spacing.sm) {
        HStack(spacing: DesignTokens.Spacing.sm) {
          Image(systemName: "magnifyingglass")
            .foregroundStyle(DesignTokens.textTertiary)
          TextField("搜索报销单标题、报销人或备注", text: Binding(
            get: { store.searchText },
            set: { store.searchText = $0 }
          ))
          .focused($isSearchFocused)
          .textFieldStyle(.plain)
          if !store.searchText.isEmpty {
            Button {
              store.searchText = ""
            } label: {
              Image(systemName: "xmark.circle.fill")
                .foregroundStyle(DesignTokens.textTertiary)
            }
            .buttonStyle(.plain)
          }
        }
        .ledgerInputFieldStyle()

        Button {
          isCreateSheetPresented = true
        } label: {
          Label("新建", systemImage: "plus")
        }
        .buttonStyle(LedgerPrimaryButtonStyle())
      }
    }
  }

  private func filterPill(title: String, isSelected: Bool, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(title)
        .font(LedgerFont.secondary.weight(isSelected ? .semibold : .regular))
        .foregroundStyle(isSelected ? DesignTokens.textOnFill : DesignTokens.textSecondary)
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(
          isSelected ? DesignTokens.brandFill : DesignTokens.bgSurface,
          in: Capsule()
        )
        .overlay(
          Capsule()
            .strokeBorder(isSelected ? Color.clear : DesignTokens.borderStrong, lineWidth: 1)
        )
    }
    .buttonStyle(.plain)
  }

  // MARK: - Row Card

  private func reimbursementRowCard(_ item: ReimbursementDTO) -> some View {
    LedgerCard(interactive: true) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        HStack(alignment: .firstTextBaseline) {
          Text(item.title)
            .font(LedgerFont.rowTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          LedgerBadge(item.status.label, tone: Self.badgeTone(for: item.status))
          if item.hasExcessAlert {
            LedgerBadge("超额预警", tone: .danger)
          }
        }

        HStack {
          Text("报销人：\(item.claimantDisplayName) · \(item.items.count) 笔明细 · v\(item.version)")
            .font(LedgerFont.meta)
            .foregroundStyle(DesignTokens.textSecondary)
          Spacer()
          Text("申请 \(MoneyFormatter.format(item.totalClaimedBaseCents, currency: baseCurrency))")
            .font(LedgerFont.rowAmount)
            .foregroundStyle(DesignTokens.textPrimary)
        }

        HStack(spacing: DesignTokens.Spacing.lg) {
          Text("净已报销 \(MoneyFormatter.format(item.netReimbursedBaseCents, currency: baseCurrency))")
            .font(LedgerFont.monoMeta)
            .foregroundStyle(DesignTokens.success)
          if item.totalUnpaidBaseCents > 0 {
            Text("待打款 \(MoneyFormatter.format(item.totalUnpaidBaseCents, currency: baseCurrency))")
              .font(LedgerFont.monoMeta.weight(.semibold))
              .foregroundStyle(DesignTokens.warning)
          }
          if item.overReimbursedBaseCents > 0 {
            Text("超额 \(MoneyFormatter.format(item.overReimbursedBaseCents, currency: baseCurrency))")
              .font(LedgerFont.monoMeta.weight(.semibold))
              .foregroundStyle(DesignTokens.danger)
          }
        }
      }
    }
  }

  static func badgeTone(for status: ReimbursementStatus) -> LedgerBadgeTone {
    switch status {
    case .draft: return .neutral
    case .submitted: return .info
    case .paid: return .success
    case .cancelled: return .danger
    }
  }
}

// MARK: - Detail View

public struct ReimbursementDetailView: View {
  @Bindable public var appModel: LedgerAppModel
  public let reimbursementID: String

  @Environment(\.dismiss) private var dismiss

  @State private var isEditSheetPresented = false
  @State private var isPayoutSheetPresented = false
  @State private var isCashReturnSheetPresented = false
  @State private var pendingAction: ConfirmableAction?

  private enum ConfirmableAction: Identifiable {
    case submit
    case returnToDraft
    case cancel
    case deleteDraft

    var id: String {
      switch self {
      case .submit: return "submit"
      case .returnToDraft: return "returnToDraft"
      case .cancel: return "cancel"
      case .deleteDraft: return "deleteDraft"
      }
    }
  }

  private let boundScope: SessionScope?
  private let boundSpaceID: String?

  public init(appModel: LedgerAppModel, reimbursementID: String) {
    self.appModel = appModel
    self.reimbursementID = reimbursementID
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID
  }

  private var store: ReimbursementsStore { appModel.reimbursementsStore }

  private var isBoundContextValid: Bool {
    guard let boundScope, let boundSpaceID else { return false }
    return appModel.authStore.isCurrentScope(boundScope)
      && appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
  }

  private var reimbursement: ReimbursementDTO? {
    guard isBoundContextValid else { return nil }
    if let detail = store.selectedDetail, detail.id == reimbursementID, detail.spaceID == boundSpaceID {
      return detail
    }
    return store.reimbursements.first(where: { $0.id == reimbursementID && $0.spaceID == boundSpaceID })
  }

  private var baseCurrency: String {
    appModel.authStore.activeSession?.activeSpace?.baseCurrency ?? "CNY"
  }

  public var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
        if let conflict = store.conflictNotice, !conflict.isEmpty {
          LedgerBanner(
            tone: .warning,
            icon: "arrow.triangle.2.circlepath.circle.fill",
            title: "版本冲突（已自动同步最新状态）",
            detail: conflict
          )
        }

        if let error = store.errorMessage, !error.isEmpty {
          LedgerBanner(
            tone: .danger,
            icon: "exclamationmark.triangle.fill",
            title: "操作失败",
            detail: error
          )
        }

        if !isBoundContextValid {
          Color.clear
        } else if let item = reimbursement {
          headerCard(item)
          actionCard(item)
          itemsCard(item)
          payoutsCard(item)
          if !item.cashReturns.isEmpty {
            cashReturnsCard(item)
          }
          AttachmentSectionView(
            authStore: appModel.authStore,
            spaceID: item.spaceID,
            targetType: .reimbursement,
            targetID: item.id,
            sectionTitle: "报销发票与凭证附件"
          )
        } else {
          LedgerSkeletonBlock(height: 140)
        }
      }
      .padding(DesignTokens.Spacing.lg)
    }
    .ledgerCanvasBackground()
    .navigationTitle(reimbursement?.title ?? "报销详情")
    .inlineNavigationTitleStyle()
    .onAppear {
      if !isBoundContextValid { dismiss() }
    }
    .task(id: reimbursementID) {
      guard isBoundContextValid else {
        dismiss()
        return
      }
      await store.loadDetail(reimbursementID: reimbursementID)
    }
    .onChange(of: appModel.authStore.activeSession?.activeSpaceID) { _, _ in
      if !isBoundContextValid {
        isEditSheetPresented = false
        isPayoutSheetPresented = false
        isCashReturnSheetPresented = false
        pendingAction = nil
        dismiss()
      }
    }
    .onChange(of: appModel.authStore.sessionGen) { _, _ in
      if !isBoundContextValid {
        isEditSheetPresented = false
        isPayoutSheetPresented = false
        isCashReturnSheetPresented = false
        pendingAction = nil
        dismiss()
      }
    }
    .onChange(of: appModel.modalResetGeneration) { _, _ in
      isEditSheetPresented = false
      isPayoutSheetPresented = false
      isCashReturnSheetPresented = false
      pendingAction = nil
      if !isBoundContextValid { dismiss() }
    }
    .onChange(of: appModel.authStore.shouldObscureContent) { _, obscured in
      if obscured {
        isEditSheetPresented = false
        isPayoutSheetPresented = false
        isCashReturnSheetPresented = false
        pendingAction = nil
      }
    }
    .sheet(isPresented: $isEditSheetPresented) {
      if let item = reimbursement,
         let scope = appModel.authStore.currentScope,
         let spaceID = appModel.authStore.activeSession?.activeSpaceID {
        ReimbursementFormSheet(
          appModel: appModel,
          existing: item,
          boundScope: scope,
          boundSpaceID: spaceID
        )
        .ledgerPrivacyProtected(authStore: appModel.authStore)
      }
    }
    .sheet(isPresented: $isPayoutSheetPresented) {
      if let item = reimbursement,
         let scope = appModel.authStore.currentScope,
         let spaceID = appModel.authStore.activeSession?.activeSpaceID {
        ReimbursementPayoutSheet(
          appModel: appModel,
          reimbursement: item,
          boundScope: scope,
          boundSpaceID: spaceID
        )
        .ledgerPrivacyProtected(authStore: appModel.authStore)
      }
    }
    .sheet(isPresented: $isCashReturnSheetPresented) {
      if let item = reimbursement,
         let scope = appModel.authStore.currentScope,
         let spaceID = appModel.authStore.activeSession?.activeSpaceID {
        ReimbursementCashReturnSheet(
          appModel: appModel,
          reimbursement: item,
          boundScope: scope,
          boundSpaceID: spaceID
        )
        .ledgerPrivacyProtected(authStore: appModel.authStore)
      }
    }
    .confirmationDialog(
      confirmationTitle,
      isPresented: Binding(
        get: { pendingAction != nil },
        set: { if !$0 { pendingAction = nil } }
      ),
      titleVisibility: .visible
    ) {
      if let action = pendingAction, let item = reimbursement {
        Button(confirmationButtonLabel(for: action), role: (action == .cancel || action == .deleteDraft) ? .destructive : nil) {
          executeAction(action, on: item)
        }
      }
      Button("取消", role: .cancel) {
        pendingAction = nil
      }
    }
  }

  private var confirmationTitle: String {
    switch pendingAction {
    case .submit: return "提交报销单进入待打款状态？"
    case .returnToDraft: return "将报销单退回草稿以便修改？"
    case .cancel: return "确认取消此报销单？取消后不可恢复。"
    case .deleteDraft: return "永久删除此报销草稿？"
    case nil: return ""
    }
  }

  private func confirmationButtonLabel(for action: ConfirmableAction) -> String {
    switch action {
    case .submit: return "确认提交"
    case .returnToDraft: return "退回草稿"
    case .cancel: return "确认取消"
    case .deleteDraft: return "永久删除"
    }
  }

  private func executeAction(_ action: ConfirmableAction, on item: ReimbursementDTO) {
    guard let scope = appModel.authStore.currentScope,
          let spaceID = appModel.authStore.activeSession?.activeSpaceID
    else { return }
    Task {
      switch action {
      case .submit:
        if await store.submit(reimbursementID: item.id, expectedVersion: item.version, boundScope: scope, boundSpaceID: spaceID) != nil {
          appModel.showToast("报销单已提交", forScope: scope, spaceID: spaceID)
        }
      case .returnToDraft:
        if await store.returnToDraft(reimbursementID: item.id, expectedVersion: item.version, boundScope: scope, boundSpaceID: spaceID) != nil {
          appModel.showToast("已退回草稿", forScope: scope, spaceID: spaceID)
        }
      case .cancel:
        if await store.cancel(reimbursementID: item.id, expectedVersion: item.version, boundScope: scope, boundSpaceID: spaceID) != nil {
          appModel.showToast("报销单已取消", forScope: scope, spaceID: spaceID)
        }
      case .deleteDraft:
        let deleted = await store.deleteDraft(reimbursementID: item.id, expectedVersion: item.version, boundScope: scope, boundSpaceID: spaceID)
        if deleted {
          appModel.showToast("草稿已删除", forScope: scope, spaceID: spaceID)
          dismiss()
        }
      }
    }
  }

  private func headerCard(_ item: ReimbursementDTO) -> some View {
    LedgerCard(topAccent: item.hasExcessAlert ? DesignTokens.danger : DesignTokens.brand) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text(item.title)
              .font(LedgerFont.pageTitle)
              .foregroundStyle(DesignTokens.textPrimary)
            Text("报销人：\(item.claimantDisplayName) · 版本 v\(item.version)")
              .font(LedgerFont.meta)
              .foregroundStyle(DesignTokens.textSecondary)
          }
          Spacer()
          LedgerBadge(item.status.label, tone: ReimbursementsView.badgeTone(for: item.status))
        }

        if let note = item.note, !note.isEmpty {
          Text(note)
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textSecondary)
        }

        if item.hasExcessAlert {
          LedgerBanner(
            tone: .danger,
            icon: "exclamationmark.octagon.fill",
            title: "检测到超额申领或退款后多退",
            detail: item.overReimbursedBaseCents > 0
              ? "当前超额实收 \(MoneyFormatter.format(item.overReimbursedBaseCents, currency: baseCurrency))，请通过下方「登记现金退回」平账。"
              : "部分条目申领金额高于退款后净支出，请核对明细。"
          )
        }

        LazyVGrid(
          columns: [GridItem(.adaptive(minimum: 130), spacing: DesignTokens.Spacing.sm)],
          spacing: DesignTokens.Spacing.sm
        ) {
          metricBox(title: "申请总额", cents: item.totalClaimedBaseCents, color: DesignTokens.textPrimary)
          metricBox(title: "实收打款", cents: item.totalReimbursedBaseCents, color: DesignTokens.success)
          metricBox(title: "现金退回", cents: item.totalReturnedBaseCents, color: DesignTokens.Domain.refund)
          metricBox(title: "剩余待打款", cents: item.totalUnpaidBaseCents, color: item.totalUnpaidBaseCents > 0 ? DesignTokens.warning : DesignTokens.textSecondary)
        }
      }
    }
  }

  private func metricBox(title: String, cents: Int64, color: Color) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(title)
        .font(LedgerFont.meta)
        .foregroundStyle(DesignTokens.textTertiary)
      Text(MoneyFormatter.format(cents, currency: baseCurrency))
        .font(LedgerFont.rowAmount)
        .foregroundStyle(color)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(DesignTokens.Spacing.sm)
    .background(DesignTokens.bgSubtle, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous))
  }

  private func actionCard(_ item: ReimbursementDTO) -> some View {
    LedgerCard {
      HStack(spacing: DesignTokens.Spacing.sm) {
        switch item.status {
        case .draft:
          Button("编辑草稿") { isEditSheetPresented = true }
            .buttonStyle(LedgerSecondaryButtonStyle())
          Button("提交报销") { pendingAction = .submit }
            .buttonStyle(LedgerPrimaryButtonStyle())
          Spacer()
          Button("取消报销") { pendingAction = .cancel }
            .buttonStyle(LedgerSecondaryButtonStyle())
          Button("删除草稿") { pendingAction = .deleteDraft }
            .buttonStyle(LedgerPrimaryButtonStyle(isDestructive: true))

        case .submitted:
          Button("登记回款 / 结算") { isPayoutSheetPresented = true }
            .buttonStyle(LedgerPrimaryButtonStyle())
          if item.payouts.isEmpty {
            Button("退回草稿") { pendingAction = .returnToDraft }
              .buttonStyle(LedgerSecondaryButtonStyle())
            Button("取消报销") { pendingAction = .cancel }
              .buttonStyle(LedgerSecondaryButtonStyle())
          }
          Spacer()

        case .paid:
          if item.totalUnpaidBaseCents > 0 {
            Button("继续登记打款") { isPayoutSheetPresented = true }
              .buttonStyle(LedgerPrimaryButtonStyle())
          }
          if item.overReimbursedBaseCents > 0 {
            Button("登记现金退回") { isCashReturnSheetPresented = true }
              .buttonStyle(LedgerPrimaryButtonStyle(isDestructive: true))
          } else {
            Text("该报销单已全部结清")
              .font(LedgerFont.secondary)
              .foregroundStyle(DesignTokens.success)
          }
          Spacer()

        case .cancelled:
          Text("报销单已取消（只读）")
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textTertiary)
          Spacer()
        }
      }
    }
  }

  private func itemsCard(_ item: ReimbursementDTO) -> some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        Text("关联支出条目（\(item.items.count)）")
          .font(LedgerFont.sectionTitle)
          .foregroundStyle(DesignTokens.textPrimary)

        ForEach(item.items) { line in
          VStack(alignment: .leading, spacing: 4) {
            HStack {
              Text(line.orderItemTitle)
                .font(LedgerFont.rowTitle)
                .foregroundStyle(DesignTokens.textPrimary)
              Spacer()
              Text("申请 \(MoneyFormatter.format(line.claimedBaseCents, currency: baseCurrency))")
                .font(LedgerFont.rowAmount)
                .foregroundStyle(DesignTokens.textPrimary)
            }
            HStack {
              Text("\(line.merchantName) · \(line.paidOn)")
                .font(LedgerFont.meta)
                .foregroundStyle(DesignTokens.textTertiary)
              Spacer()
              Text("净支出 \(MoneyFormatter.format(line.postRefundBaseCents, currency: baseCurrency)) · 已收 \(MoneyFormatter.format(line.reimbursedBaseCents, currency: baseCurrency))")
                .font(LedgerFont.monoMeta)
                .foregroundStyle(DesignTokens.textSecondary)
            }
            if line.overReimbursedBaseCents > 0 {
              Text("超额实收 \(MoneyFormatter.format(line.overReimbursedBaseCents, currency: baseCurrency))")
                .font(LedgerFont.monoMeta.weight(.semibold))
                .foregroundStyle(DesignTokens.danger)
            }
          }
          .padding(DesignTokens.Spacing.sm)
          .background(DesignTokens.bgSubtle, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous))
        }
      }
    }
  }

  private func payoutsCard(_ item: ReimbursementDTO) -> some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        Text("回款 / 打款记录（\(item.payouts.count)）")
          .font(LedgerFont.sectionTitle)
          .foregroundStyle(DesignTokens.textPrimary)

        if item.payouts.isEmpty {
          Text("暂未登记打款记录。")
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textTertiary)
        } else {
          ForEach(item.payouts) { payout in
            HStack {
              VStack(alignment: .leading, spacing: 2) {
                Text(payout.orderItemTitle)
                  .font(LedgerFont.rowTitle)
                  .foregroundStyle(DesignTokens.textPrimary)
                Text("\(payout.paidOn) · 入账账户：\(payout.reimbursedAccountName ?? "未指定")\(payout.note.map { " · \($0)" } ?? "")")
                  .font(LedgerFont.meta)
                  .foregroundStyle(DesignTokens.textSecondary)
              }
              Spacer()
              Text("+\(MoneyFormatter.format(payout.payoutBaseCents, currency: baseCurrency))")
                .font(LedgerFont.rowAmount)
                .foregroundStyle(DesignTokens.success)
            }
            .padding(DesignTokens.Spacing.sm)
            .background(DesignTokens.bgSubtle, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous))
          }
        }
      }
    }
  }

  private func cashReturnsCard(_ item: ReimbursementDTO) -> some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        Text("超额现金退回记录（\(item.cashReturns.count)）")
          .font(LedgerFont.sectionTitle)
          .foregroundStyle(DesignTokens.textPrimary)
        ForEach(item.cashReturns) { ret in
          HStack {
            VStack(alignment: .leading, spacing: 2) {
              Text(ret.orderItemTitle)
                .font(LedgerFont.rowTitle)
                .foregroundStyle(DesignTokens.textPrimary)
              Text("\(ret.returnedOn) · 退回账户：\(ret.returnAccountName ?? "未指定")")
                .font(LedgerFont.meta)
                .foregroundStyle(DesignTokens.textSecondary)
            }
            Spacer()
            Text("-\(MoneyFormatter.format(ret.amountBaseCents, currency: baseCurrency))")
              .font(LedgerFont.rowAmount)
              .foregroundStyle(DesignTokens.Domain.refund)
          }
          .padding(DesignTokens.Spacing.sm)
          .background(DesignTokens.bgSubtle, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous))
        }
      }
    }
  }
}

// MARK: - Create / Edit Form Sheet

public struct ReimbursementFormSheet: View {
  @Bindable public var appModel: LedgerAppModel
  public let existing: ReimbursementDTO?
  public let boundScope: SessionScope
  public let boundSpaceID: String

  @Environment(\.dismiss) private var dismiss

  @State private var title: String
  @State private var note: String
  @State private var selectedItemIDs: Set<String>
  @State private var customClaimAmounts: [String: String]
  @State private var validationError: String?

  public init(
    appModel: LedgerAppModel,
    existing: ReimbursementDTO?,
    boundScope: SessionScope,
    boundSpaceID: String
  ) {
    self.appModel = appModel
    self.existing = existing
    self.boundScope = boundScope
    self.boundSpaceID = boundSpaceID
    _title = State(initialValue: existing?.title ?? "")
    _note = State(initialValue: existing?.note ?? "")
    _selectedItemIDs = State(initialValue: Set(existing?.items.map(\.orderItemID) ?? []))
    var amounts: [String: String] = [:]
    for line in existing?.items ?? [] {
      amounts[line.orderItemID] = MoneyFormatter.centsToDecimalInput(line.claimedBaseCents)
    }
    _customClaimAmounts = State(initialValue: amounts)
  }

  private var baseCurrency: String {
    appModel.authStore.activeSession?.activeSpace?.baseCurrency ?? "CNY"
  }

  private var isBoundContextValid: Bool {
    appModel.authStore.isCurrentScope(boundScope)
      && appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
      && !appModel.authStore.shouldObscureContent
  }

  private var candidateExpenseItems: [LedgerItemDTO] {
    appModel.overviewStore.items
  }

  public var body: some View {
    NavigationStack {
      Form {
        if let validationError {
          Section {
            LedgerBanner(tone: .danger, icon: "exclamationmark.triangle.fill", title: "请检查表单", detail: validationError)
          }
        }

        Section("基本信息") {
          TextField("报销单标题（如：2026-12 差旅报销）", text: $title)
          TextField("备注（可选）", text: $note)
        }

        Section("选择关联支出条目（已选 \(selectedItemIDs.count) 笔）") {
          if candidateExpenseItems.isEmpty {
            Text("当前总览流中暂无可选支出条目，请先在总览加载或记一笔支出。")
              .font(LedgerFont.secondary)
              .foregroundStyle(DesignTokens.textTertiary)
          } else {
            ForEach(candidateExpenseItems) { item in
              let isSelected = selectedItemIDs.contains(item.id)
              VStack(alignment: .leading, spacing: 6) {
                Button {
                  if isSelected {
                    selectedItemIDs.remove(item.id)
                  } else {
                    selectedItemIDs.insert(item.id)
                    if customClaimAmounts[item.id] == nil {
                      customClaimAmounts[item.id] = MoneyFormatter.centsToDecimalInput(max(0, item.netBaseCents))
                    }
                  }
                } label: {
                  HStack {
                    Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                      .foregroundStyle(isSelected ? DesignTokens.brand : DesignTokens.textTertiary)
                    VStack(alignment: .leading, spacing: 2) {
                      Text(item.title)
                        .font(LedgerFont.rowTitle)
                        .foregroundStyle(DesignTokens.textPrimary)
                      Text("\(item.merchantName) · \(item.paidOn)")
                        .font(LedgerFont.meta)
                        .foregroundStyle(DesignTokens.textSecondary)
                    }
                    Spacer()
                    Text(MoneyFormatter.format(item.netBaseCents, currency: baseCurrency))
                      .font(LedgerFont.rowAmount)
                      .foregroundStyle(DesignTokens.textPrimary)
                  }
                }
                .buttonStyle(.plain)

                if isSelected {
                  HStack {
                    Text("申领金额（元）")
                      .font(LedgerFont.meta)
                      .foregroundStyle(DesignTokens.textSecondary)
                    TextField("留空默认全额", text: Binding(
                      get: { customClaimAmounts[item.id] ?? "" },
                      set: { customClaimAmounts[item.id] = $0 }
                    ))
                    .ledgerInputFieldStyle()
                    .frame(width: 140)
                  }
                }
              }
            }
          }
        }
      }
      .navigationTitle(existing == nil ? "新建报销单" : "编辑报销草稿")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(existing == nil ? "创建草稿" : "保存修改") {
            Task { await save() }
          }
          .disabled(appModel.reimbursementsStore.isSubmitting)
        }
      }
    }
    #if os(macOS)
    .frame(minWidth: 520, minHeight: 480)
    #else
    .presentationDetents([.large])
    #endif
    .onChange(of: appModel.modalResetGeneration) { _, _ in dismiss() }
    .onChange(of: appModel.authStore.shouldObscureContent) { _, obscured in
      if obscured { dismiss() }
    }
  }

  private func save() async {
    guard isBoundContextValid else {
      dismiss()
      return
    }
    let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanTitle.isEmpty else {
      validationError = "报销单标题不能为空。"
      return
    }
    guard !selectedItemIDs.isEmpty else {
      validationError = "请至少选择一笔关联支出条目。"
      return
    }

    var itemInputs: [ReimbursementDraftItemInput] = []
    for orderItemID in selectedItemIDs.sorted() {
      let rawAmount = (customClaimAmounts[orderItemID] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      let cents: Int64?
      if rawAmount.isEmpty {
        cents = nil
      } else {
        guard let parsed = try? MoneyFormatter.parseMajorToCents(rawAmount, allowNegative: false, allowZero: false), parsed > 0 else {
          validationError = "申领金额必须为正数。"
          return
        }
        cents = parsed
      }
      itemInputs.append(ReimbursementDraftItemInput(orderItemID: orderItemID, claimedBaseCents: cents))
    }

    let cleanNote = note.trimmingCharacters(in: .whitespacesAndNewlines)
    validationError = nil

    if let existing {
      let payload = UpdateReimbursementRequest(
        title: cleanTitle,
        note: cleanNote.isEmpty ? nil : cleanNote,
        items: itemInputs,
        expectedVersion: existing.version
      )
      if await appModel.reimbursementsStore.update(
        reimbursementID: existing.id,
        payload: payload,
        boundScope: boundScope,
        boundSpaceID: boundSpaceID
      ) != nil {
        appModel.showToast("报销草稿已更新", forScope: boundScope, spaceID: boundSpaceID)
        dismiss()
      }
    } else {
      let payload = CreateReimbursementRequest(
        title: cleanTitle,
        note: cleanNote.isEmpty ? nil : cleanNote,
        items: itemInputs
      )
      if await appModel.reimbursementsStore.create(
        payload,
        boundScope: boundScope,
        boundSpaceID: boundSpaceID
      ) != nil {
        appModel.showToast("报销单已创建", forScope: boundScope, spaceID: boundSpaceID)
        dismiss()
      }
    }
  }
}

// MARK: - Payout Settlement Sheet (Idempotent)

public struct ReimbursementPayoutSheet: View {
  @Bindable public var appModel: LedgerAppModel
  public let reimbursement: ReimbursementDTO
  public let boundScope: SessionScope
  public let boundSpaceID: String

  @Environment(\.dismiss) private var dismiss

  @State private var settleAllRemaining: Bool = true
  @State private var selectedOrderItemID: String
  @State private var amountText: String
  @State private var reimbursedAccountID: String = ""
  @State private var paidOnText: String
  @State private var note: String = ""
  @State private var validationError: String?

  public init(
    appModel: LedgerAppModel,
    reimbursement: ReimbursementDTO,
    boundScope: SessionScope,
    boundSpaceID: String
  ) {
    self.appModel = appModel
    self.reimbursement = reimbursement
    self.boundScope = boundScope
    self.boundSpaceID = boundSpaceID
    let firstUnpaid = reimbursement.items.first(where: { $0.unpaidBaseCents > 0 }) ?? reimbursement.items.first
    _selectedOrderItemID = State(initialValue: firstUnpaid?.orderItemID ?? "")
    _amountText = State(initialValue: MoneyFormatter.centsToDecimalInput(firstUnpaid?.unpaidBaseCents ?? reimbursement.totalUnpaidBaseCents))
    let tz = appModel.authStore.activeSession?.activeSpace?.timezone ?? "Asia/Shanghai"
    _paidOnText = State(initialValue: SpaceDateHelper.calendarDate(from: appModel.authStore.clock(), timezoneIdentifier: tz))
  }

  private var baseCurrency: String {
    appModel.authStore.activeSession?.activeSpace?.baseCurrency ?? "CNY"
  }

  private var isBoundContextValid: Bool {
    appModel.authStore.isCurrentScope(boundScope)
      && appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
      && !appModel.authStore.shouldObscureContent
  }

  public var body: some View {
    NavigationStack {
      Form {
        if let validationError {
          Section {
            LedgerBanner(tone: .danger, icon: "exclamationmark.triangle.fill", title: "请检查回款输入", detail: validationError)
          }
        }

        Section("回款方式") {
          Toggle("一键结清全部剩余待打款（\(MoneyFormatter.format(reimbursement.totalUnpaidBaseCents, currency: baseCurrency))）", isOn: $settleAllRemaining)
            .tint(DesignTokens.brand)

          if !settleAllRemaining {
            Picker("选择明细项", selection: $selectedOrderItemID) {
              ForEach(reimbursement.items) { line in
                Text("\(line.orderItemTitle)（待打款 \(MoneyFormatter.format(line.unpaidBaseCents, currency: baseCurrency))）")
                  .tag(line.orderItemID)
              }
            }
            TextField("本次实收金额（元）", text: $amountText)
          }
        }

        Section("入账信息") {
          Picker("入账资金账户（可选）", selection: $reimbursedAccountID) {
            Text("不指定账户").tag("")
            ForEach(appModel.overviewStore.dictionaries.fundingAccounts) { account in
              Text("\(account.name)（\(account.currency)）").tag(account.id)
            }
          }
          TextField("回款日期（YYYY-MM-DD）", text: $paidOnText)
          TextField("备注（可选）", text: $note)
        }
      }
      .navigationTitle("登记报销回款")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button("确认入账") {
            Task { await submitPayout() }
          }
          .disabled(appModel.reimbursementsStore.isSubmitting)
        }
      }
    }
    #if os(macOS)
    .frame(minWidth: 460, minHeight: 380)
    #else
    .presentationDetents([.medium, .large])
    #endif
    .onChange(of: appModel.modalResetGeneration) { _, _ in dismiss() }
    .onChange(of: appModel.authStore.shouldObscureContent) { _, obscured in
      if obscured { dismiss() }
    }
  }

  private func submitPayout() async {
    guard isBoundContextValid else {
      dismiss()
      return
    }
    let cleanDate = paidOnText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard cleanDate.count == 10 else {
      validationError = "请输入有效回款日期（YYYY-MM-DD）。"
      return
    }

    var targetItemID: String? = nil
    var cents: Int64? = nil
    if !settleAllRemaining {
      guard !selectedOrderItemID.isEmpty else {
        validationError = "请选择需要登记回款的支出明细。"
        return
      }
      guard let parsed = try? MoneyFormatter.parseMajorToCents(amountText, allowNegative: false, allowZero: false), parsed > 0 else {
        validationError = "回款金额必须为正数。"
        return
      }
      targetItemID = selectedOrderItemID
      cents = parsed
    }

    validationError = nil
    let cleanNote = note.trimmingCharacters(in: .whitespacesAndNewlines)
    let ok = await appModel.reimbursementsStore.recordPayout(
      reimbursementID: reimbursement.id,
      orderItemID: targetItemID,
      payoutBaseCents: cents,
      reimbursedAccountID: reimbursedAccountID.isEmpty ? nil : reimbursedAccountID,
      paidOn: cleanDate,
      note: cleanNote.isEmpty ? nil : cleanNote,
      expectedVersion: reimbursement.version,
      boundScope: boundScope,
      boundSpaceID: boundSpaceID
    )
    if ok {
      appModel.showToast("报销回款已登记", forScope: boundScope, spaceID: boundSpaceID)
      dismiss()
    }
  }
}

// MARK: - Cash Return Sheet (Over-reimbursed)

public struct ReimbursementCashReturnSheet: View {
  @Bindable public var appModel: LedgerAppModel
  public let reimbursement: ReimbursementDTO
  public let boundScope: SessionScope
  public let boundSpaceID: String

  @Environment(\.dismiss) private var dismiss

  @State private var selectedOrderItemID: String
  @State private var amountText: String
  @State private var returnAccountID: String = ""
  @State private var returnedOnText: String
  @State private var note: String = ""
  @State private var validationError: String?

  public init(
    appModel: LedgerAppModel,
    reimbursement: ReimbursementDTO,
    boundScope: SessionScope,
    boundSpaceID: String
  ) {
    self.appModel = appModel
    self.reimbursement = reimbursement
    self.boundScope = boundScope
    self.boundSpaceID = boundSpaceID
    let overItem = reimbursement.items.first(where: { $0.overReimbursedBaseCents > 0 }) ?? reimbursement.items.first
    _selectedOrderItemID = State(initialValue: overItem?.orderItemID ?? "")
    _amountText = State(initialValue: MoneyFormatter.centsToDecimalInput(overItem?.overReimbursedBaseCents ?? reimbursement.overReimbursedBaseCents))
    let tz = appModel.authStore.activeSession?.activeSpace?.timezone ?? "Asia/Shanghai"
    _returnedOnText = State(initialValue: SpaceDateHelper.calendarDate(from: appModel.authStore.clock(), timezoneIdentifier: tz))
  }

  private var baseCurrency: String {
    appModel.authStore.activeSession?.activeSpace?.baseCurrency ?? "CNY"
  }

  private var isBoundContextValid: Bool {
    appModel.authStore.isCurrentScope(boundScope)
      && appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
      && !appModel.authStore.shouldObscureContent
  }

  public var body: some View {
    NavigationStack {
      Form {
        if let validationError {
          Section {
            LedgerBanner(tone: .danger, icon: "exclamationmark.triangle.fill", title: "请检查退回信息", detail: validationError)
          }
        }

        Section("退回明细") {
          Picker("超额明细项", selection: $selectedOrderItemID) {
            ForEach(reimbursement.items) { line in
              Text("\(line.orderItemTitle)（超额 \(MoneyFormatter.format(line.overReimbursedBaseCents, currency: baseCurrency))）")
                .tag(line.orderItemID)
            }
          }
          TextField("退回金额（元）", text: $amountText)
          Picker("退回账户（可选）", selection: $returnAccountID) {
            Text("不指定账户").tag("")
            ForEach(appModel.overviewStore.dictionaries.fundingAccounts) { account in
              Text("\(account.name)（\(account.currency)）").tag(account.id)
            }
          }
          TextField("退回日期（YYYY-MM-DD）", text: $returnedOnText)
          TextField("备注（可选）", text: $note)
        }
      }
      .navigationTitle("登记超额现金退回")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button("确认退回") {
            Task { await submitReturn() }
          }
          .disabled(appModel.reimbursementsStore.isSubmitting)
        }
      }
    }
    #if os(macOS)
    .frame(minWidth: 460, minHeight: 380)
    #else
    .presentationDetents([.medium, .large])
    #endif
    .onChange(of: appModel.modalResetGeneration) { _, _ in dismiss() }
    .onChange(of: appModel.authStore.shouldObscureContent) { _, obscured in
      if obscured { dismiss() }
    }
  }

  private func submitReturn() async {
    guard isBoundContextValid else {
      dismiss()
      return
    }
    guard !selectedOrderItemID.isEmpty else {
      validationError = "请选择需要退回的明细项。"
      return
    }
    guard let cents = try? MoneyFormatter.parseMajorToCents(amountText, allowNegative: false, allowZero: false), cents > 0 else {
      validationError = "退回金额必须为正数。"
      return
    }
    let cleanDate = returnedOnText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard cleanDate.count == 10 else {
      validationError = "请输入有效退回日期（YYYY-MM-DD）。"
      return
    }
    validationError = nil
    let cleanNote = note.trimmingCharacters(in: .whitespacesAndNewlines)
    let payload = RecordReimbursementCashReturnRequest(
      orderItemID: selectedOrderItemID,
      amountBaseCents: cents,
      returnAccountID: returnAccountID.isEmpty ? nil : returnAccountID,
      returnedOn: cleanDate,
      note: cleanNote.isEmpty ? nil : cleanNote,
      expectedVersion: reimbursement.version
    )
    let ok = await appModel.reimbursementsStore.recordCashReturn(
      reimbursementID: reimbursement.id,
      payload: payload,
      boundScope: boundScope,
      boundSpaceID: boundSpaceID
    )
    if ok {
      appModel.showToast("已登记现金退回", forScope: boundScope, spaceID: boundSpaceID)
      dismiss()
    }
  }
}
