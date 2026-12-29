import SwiftUI

public struct ReviewQueueView: View {
  @Bindable public var appModel: LedgerAppModel
  public let onOpenReimbursements: (() -> Void)?

  @State private var batchAccountID: String = ""
  @State private var rememberChannelRule: Bool = false

  @State private var editingOrderItem: ReviewQueueOrderItemDTO?
  @State private var adjustingFrozenItem: ReviewQueueOrderItemDTO?
  @State private var fundingPayment: ReviewQueuePaymentDTO?
  @State private var confirmingPayment: ReviewQueuePaymentDTO?
  @State private var attachmentPaymentTarget: (paymentID: String, title: String)?
  @State private var linkingRefund: ReviewQueueRefundDTO?
  @State private var completingIncome: ReviewQueueIncomeDTO?
  @State private var resolvingConflict: ReviewQueueSourceConflictDTO?

  public init(appModel: LedgerAppModel, onOpenReimbursements: (() -> Void)? = nil) {
    self.appModel = appModel
    self.onOpenReimbursements = onOpenReimbursements
  }

  private var store: ReviewQueueStore { appModel.reviewQueueStore }
  private var authStore: AuthSessionStore { appModel.authStore }
  private var dicts: SpaceDictionariesSnapshot { appModel.overviewStore.dictionaries }
  private var currentSpaceID: String { authStore.activeSession?.activeSpace?.id ?? "" }

  public var body: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
        if let conflictNotice = store.conflictNotice {
          LedgerBanner(
            tone: .warning,
            icon: "arrow.triangle.2.circlepath.circle.fill",
            title: "检测到其他端已更新（409 乐观锁冲突）",
            detail: conflictNotice,
            actionTitle: "知道了"
          ) {
            store.dismissConflictNotice()
          }
        }

        if let error = store.errorMessage {
          LedgerBanner(
            tone: .danger,
            icon: "exclamationmark.triangle.fill",
            title: "待核对操作提示",
            detail: error,
            actionTitle: "刷新"
          ) {
            Task { await store.refresh() }
          }
        }

        filterBar

        if !store.selectedBatchPayments.isEmpty {
          batchFundingCard
        }

        if store.isLoading && store.queue == nil {
          VStack(spacing: DesignTokens.Spacing.md) {
            LedgerSkeletonBlock(height: 96)
            LedgerSkeletonBlock(height: 120)
            LedgerSkeletonBlock(height: 120)
          }
        } else if store.totalCount == 0 {
          LedgerCard(topAccent: DesignTokens.success) {
            ContentUnavailableView {
              Label("待核对队列已清零", systemImage: "checkmark.seal.fill")
            } description: {
              Text("当前空间所有消费、付款账户、退款、收入与来源冲突均已核平。")
            }
            .padding(.vertical, DesignTokens.Spacing.xl)
          }
        } else {
          queueSections
        }
      }
      .padding(DesignTokens.Spacing.lg)
      .frame(maxWidth: 1020)
      .frame(maxWidth: .infinity)
    }
    .ledgerCanvasBackground()
    .overlay(alignment: .top) {
      LedgerTopProgressBar(isActive: store.isLoading || store.isSubmitting)
    }
    .navigationTitle("待核对")
    .inlineNavigationTitleStyle()
    .refreshable {
      await store.refresh()
    }
    .task(id: currentSpaceID) {
      if dicts.accounts.isEmpty {
        await appModel.overviewStore.loadDictionariesIfNeeded()
      }
      await store.refresh()
    }
    .onChange(of: appModel.modalResetGeneration) { _, _ in
      dismissAllSheets()
    }
    .onChange(of: authStore.shouldObscureContent) { _, obscured in
      if obscured { dismissAllSheets() }
    }
    .sheet(item: $editingOrderItem) { item in
      ResolveOrderItemSheet(appModel: appModel, item: item)
        .ledgerPrivacyProtected(authStore: authStore)
    }
    .sheet(item: $adjustingFrozenItem) { item in
      AdjustFrozenAllocationSheet(appModel: appModel, item: item)
        .ledgerPrivacyProtected(authStore: authStore)
    }
    .sheet(item: $fundingPayment) { payment in
      SinglePaymentFundingSheet(appModel: appModel, payment: payment)
        .ledgerPrivacyProtected(authStore: authStore)
    }
    .sheet(item: $confirmingPayment) { payment in
      ConfirmPaymentReconciledSheet(appModel: appModel, payment: payment)
        .ledgerPrivacyProtected(authStore: authStore)
    }
    .sheet(item: $linkingRefund) { refund in
      LinkRefundOrderItemSheet(appModel: appModel, refund: refund)
        .ledgerPrivacyProtected(authStore: authStore)
    }
    .sheet(item: $completingIncome) { income in
      CompleteIncomeAccountSheet(appModel: appModel, income: income)
        .ledgerPrivacyProtected(authStore: authStore)
    }
    .sheet(item: $resolvingConflict) { conflict in
      ResolveSourceConflictSheet(appModel: appModel, conflict: conflict)
        .ledgerPrivacyProtected(authStore: authStore)
    }
    .sheet(isPresented: Binding(
      get: { attachmentPaymentTarget != nil },
      set: { if !$0 { attachmentPaymentTarget = nil } }
    )) {
      if let target = attachmentPaymentTarget {
        NavigationStack {
          ScrollView {
            AttachmentSectionView(
              authStore: authStore,
              spaceID: currentSpaceID,
              targetType: .payment,
              targetID: target.paymentID,
              sectionTitle: "关联小票与发票 · \(target.title)"
            )
            .padding(DesignTokens.Spacing.lg)
          }
          .ledgerCanvasBackground()
          .navigationTitle("条目附件")
          .inlineNavigationTitleStyle()
          .toolbar {
            ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
              Button("关闭") { attachmentPaymentTarget = nil }
            }
          }
        }
        #if os(macOS)
        .frame(minWidth: 460, minHeight: 360)
        #else
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(DesignTokens.Radius.sheet)
        #endif
        .ledgerPrivacyProtected(authStore: authStore)
      }
    }
  }

  private func dismissAllSheets() {
    editingOrderItem = nil
    adjustingFrozenItem = nil
    fundingPayment = nil
    confirmingPayment = nil
    attachmentPaymentTarget = nil
    linkingRefund = nil
    completingIncome = nil
    resolvingConflict = nil
    batchAccountID = ""
    rememberChannelRule = false
  }

  private var filterBar: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: DesignTokens.Spacing.sm) {
        ForEach(ReviewQueueFilterKind.allCases) { kind in
          let count = store.count(for: kind)
          let selected = store.selectedFilter == kind
          Button {
            store.selectedFilter = kind
          } label: {
            HStack(spacing: 5) {
              Text(kind.label)
              Text("\(count)")
                .monospacedDigit()
                .foregroundStyle(selected ? DesignTokens.brand : DesignTokens.textTertiary)
            }
            .font(selected ? LedgerFont.secondary.weight(.semibold) : LedgerFont.secondary)
            .foregroundStyle(selected ? DesignTokens.brand : DesignTokens.textSecondary)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .frame(minHeight: 34)
            .background(selected ? DesignTokens.brandSoft : DesignTokens.bgSubtle, in: Capsule())
            .overlay(
              Capsule()
                .strokeBorder(selected ? DesignTokens.brand.opacity(0.4) : DesignTokens.borderSubtle, lineWidth: 1)
            )
          }
          .buttonStyle(.plain)
        }
      }
    }
  }

  private var batchFundingCard: some View {
    let selectedRows = store.selectedBatchPayments
    let currency = selectedRows.first?.currency ?? "CNY"
    let matchingAccounts = dicts.fundingAccounts.filter { $0.currency == currency }
    let sameChannel = selectedRows.first?.channelAccountID != nil
      && selectedRows.allSatisfy { $0.channelAccountID == selectedRows.first?.channelAccountID }

    return LedgerCard(topAccent: DesignTokens.brand) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        HStack {
          Text("已选 \(selectedRows.count) 笔待补账户付款（\(currency)）")
            .font(LedgerFont.sectionTitle)
            .monospacedDigit()
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          Button("清空勾选") {
            store.clearSelection()
          }
          .font(LedgerFont.meta.weight(.semibold))
          .foregroundStyle(DesignTokens.textSecondary)
          .buttonStyle(.plain)
        }

        Picker("统一资金账户", selection: $batchAccountID) {
          Text("请选择 \(currency) 资金账户").tag("")
          ForEach(matchingAccounts) { acct in
            Text("\(acct.name) (\(acct.currency))").tag(acct.id)
          }
        }

        if sameChannel {
          Toggle("记住此支付渠道的默认资金账户", isOn: $rememberChannelRule)
            .font(LedgerFont.body)
            .tint(DesignTokens.brandFill)
        }

        Button {
          guard let scope = authStore.currentScope,
                let spaceID = authStore.activeSession?.activeSpaceID,
                !batchAccountID.isEmpty
          else { return }
          let refs = selectedRows.map { PaymentRowVersionRef(id: $0.paymentID, version: $0.version) }
          Task {
            let ok = await store.batchFundPayments(
              rows: refs,
              accountID: batchAccountID,
              remember: sameChannel && rememberChannelRule,
              boundScope: scope,
              boundSpaceID: spaceID
            )
            if ok {
              appModel.showToast("已批量补齐 \(refs.count) 笔付款的资金账户。", forScope: scope, spaceID: spaceID)
              batchAccountID = ""
              rememberChannelRule = false
            }
          }
        } label: {
          HStack(spacing: DesignTokens.Spacing.sm) {
            if store.isSubmitting {
              ProgressView().controlSize(.small).tint(DesignTokens.textOnFill)
            }
            Text("确认批量补齐账户（\(selectedRows.count) 笔）")
              .monospacedDigit()
          }
          .frame(maxWidth: .infinity)
        }
        .buttonStyle(LedgerPrimaryButtonStyle())
        .disabled(batchAccountID.isEmpty || store.isSubmitting)
      }
    }
  }

  @ViewBuilder
  private var queueSections: some View {
    let filter = store.selectedFilter
    if (filter == .all || filter == .payments) && !store.payments.isEmpty {
      sectionHeader("待补资金账户与核平付款", count: store.payments.count)
      ForEach(store.payments) { payment in
        paymentCard(payment)
      }
    }

    if (filter == .all || filter == .orderItems) && !store.orderItems.isEmpty {
      sectionHeader("待核消费明细", count: store.orderItems.count)
      ForEach(store.orderItems) { item in
        orderItemCard(item)
      }
    }

    if (filter == .all || filter == .refunds) && !store.refunds.isEmpty {
      sectionHeader("待核退款匹配", count: store.refunds.count)
      ForEach(store.refunds) { refund in
        refundCard(refund)
      }
    }

    if (filter == .all || filter == .incomes) && !store.incomes.isEmpty {
      sectionHeader("待补账户收入", count: store.incomes.count)
      ForEach(store.incomes) { income in
        incomeCard(income)
      }
    }

    if (filter == .all || filter == .sourceConflicts) && !store.sourceConflicts.isEmpty {
      sectionHeader("账单来源冲突", count: store.sourceConflicts.count)
      ForEach(store.sourceConflicts) { conflict in
        conflictCard(conflict)
      }
    }

    if (filter == .all || filter == .reimbursements) && !store.reimbursements.isEmpty {
      sectionHeader("报销超额预警", count: store.reimbursements.count)
      ForEach(store.reimbursements) { reimb in
        reimbursementAlertCard(reimb)
      }
    }

    if store.count(for: filter) == 0 && filter != .all {
      LedgerCard {
        ContentUnavailableView {
          Label("当前分类暂无待核对项", systemImage: "checkmark.circle")
        } description: {
          Text("可切换其他分类或点击「全部」查看剩余待核项目。")
        } actions: {
          Button("查看全部") { store.selectedFilter = .all }
            .buttonStyle(LedgerSecondaryButtonStyle())
        }
      }
    }
  }

  private func sectionHeader(_ title: String, count: Int) -> some View {
    HStack {
      Text(title)
        .font(LedgerFont.sectionTitle)
        .foregroundStyle(DesignTokens.textPrimary)
      LedgerBadge("\(count)", tone: .warning, monospaced: true)
      Spacer()
    }
  }

  // MARK: - Cards

  private func paymentCard(_ payment: ReviewQueuePaymentDTO) -> some View {
    let isSelected = store.selectedPaymentIDs.contains(payment.paymentID)
    return LedgerCard(topAccent: isSelected ? DesignTokens.brand : nil, interactive: true) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        HStack(alignment: .top, spacing: DesignTokens.Spacing.sm) {
          if payment.isMissingFundingOnly {
            Button {
              store.togglePaymentSelection(payment)
            } label: {
              Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                .font(.title3)
                .foregroundStyle(isSelected ? DesignTokens.brand : DesignTokens.borderStrong)
                .frame(minWidth: 32, minHeight: 32)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(isSelected ? "取消勾选" : "勾选批量补账户")
          }

          VStack(alignment: .leading, spacing: 3) {
            Text(payment.primaryTitle)
              .font(LedgerFont.rowTitle)
              .foregroundStyle(DesignTokens.textPrimary)
              .lineLimit(2)
            HStack(spacing: DesignTokens.Spacing.sm) {
              Text(payment.paidOn)
                .font(LedgerFont.monoMeta)
                .foregroundStyle(DesignTokens.textSecondary)
              if let ch = payment.channelAccountName {
                Text("· \(ch)")
                  .font(LedgerFont.meta)
                  .foregroundStyle(DesignTokens.textSecondary)
              }
              Text("· v\(payment.version)")
                .font(LedgerFont.monoMeta)
                .foregroundStyle(DesignTokens.textTertiary)
            }
          }

          Spacer()

          Text(MoneyFormatter.format(payment.amountCents, currency: payment.currency))
            .font(LedgerFont.rowAmount)
            .foregroundStyle(DesignTokens.textPrimary)
        }

        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 6) {
            ForEach(payment.reasonLabels, id: \.self) { label in
              LedgerBadge(label, tone: .warning)
            }
            if payment.paymentDiffCents != 0 {
              LedgerBadge(
                "分摊差额 \(MoneyFormatter.format(payment.paymentDiffCents, currency: payment.currency, signed: true))",
                tone: .danger,
                monospaced: true
              )
            }
          }
        }

        HStack(spacing: DesignTokens.Spacing.sm) {
          if payment.reasons.contains("missing_funding_account") {
            Button("补资金账户") {
              fundingPayment = payment
            }
            .buttonStyle(LedgerPrimaryButtonStyle())
          }
          if payment.canConfirmReconciled {
            Button("人工确认核平") {
              confirmingPayment = payment
            }
            .buttonStyle(LedgerSecondaryButtonStyle())
          }
          Button {
            attachmentPaymentTarget = (payment.paymentID, payment.primaryTitle)
          } label: {
            Label("小票", systemImage: "paperclip")
          }
          .buttonStyle(LedgerSecondaryButtonStyle())
        }
      }
    }
  }

  private func orderItemCard(_ item: ReviewQueueOrderItemDTO) -> some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        HStack(alignment: .top) {
          VStack(alignment: .leading, spacing: 3) {
            Text(item.title)
              .font(LedgerFont.rowTitle)
              .foregroundStyle(DesignTokens.textPrimary)
            HStack(spacing: DesignTokens.Spacing.sm) {
              Text(item.paidOn)
                .font(LedgerFont.monoMeta)
                .foregroundStyle(DesignTokens.textSecondary)
              Text("· \(item.merchantName)")
                .font(LedgerFont.meta)
                .foregroundStyle(DesignTokens.textSecondary)
              Text("· \(item.categoryDisplayPath)")
                .font(LedgerFont.meta)
                .foregroundStyle(DesignTokens.textTertiary)
            }
          }
          Spacer()
          Text(MoneyFormatter.format(item.allocatedBaseCents, currency: item.baseCurrency))
            .font(LedgerFont.rowAmount)
            .foregroundStyle(DesignTokens.textPrimary)
        }

        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 6) {
            ForEach(item.reasonLabels, id: \.self) { label in
              LedgerBadge(label, tone: .warning)
            }
            LedgerBadge(item.accountingType.shortBadge, tone: item.accountingType == .assetPurchase ? .asset : .brand)
          }
        }

        HStack(spacing: DesignTokens.Spacing.sm) {
          Button("归类与确认") {
            editingOrderItem = item
          }
          .buttonStyle(LedgerPrimaryButtonStyle())

          if item.allocationFrozen {
            Button("调整冻结分摊") {
              adjustingFrozenItem = item
            }
            .buttonStyle(LedgerSecondaryButtonStyle())
          }

          Button {
            attachmentPaymentTarget = (item.paymentID, item.title)
          } label: {
            Label("小票", systemImage: "paperclip")
          }
          .buttonStyle(LedgerSecondaryButtonStyle())
        }
      }
    }
  }

  private func refundCard(_ refund: ReviewQueueRefundDTO) -> some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        HStack(alignment: .top) {
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
              Text(refund.counterpartyName ?? refund.candidateMerchantName ?? "待核退款")
                .font(LedgerFont.rowTitle)
                .foregroundStyle(DesignTokens.textPrimary)
              LedgerBadge(refund.matchStatus == "candidate" ? "候选匹配" : "未匹配原单", tone: .refund)
            }
            Text("退款日 \(refund.refundedOn) · v\(refund.version)")
              .font(LedgerFont.monoMeta)
              .foregroundStyle(DesignTokens.textSecondary)
          }
          Spacer()
          Text("+\(MoneyFormatter.format(refund.amountCents, currency: refund.currency))")
            .font(LedgerFont.rowAmount)
            .foregroundStyle(DesignTokens.Domain.refund)
        }

        if let candidateTitle = refund.candidateTitle, let candidateID = refund.candidateOrderItemID {
          HStack(spacing: DesignTokens.Spacing.sm) {
            Image(systemName: "link")
              .foregroundStyle(DesignTokens.brand)
            VStack(alignment: .leading, spacing: 2) {
              Text("候选原消费：\(candidateTitle)")
                .font(LedgerFont.secondary.weight(.medium))
                .foregroundStyle(DesignTokens.textPrimary)
              if let candAmt = refund.candidateAllocatedOrderCents {
                Text("原消费额 \(MoneyFormatter.format(candAmt, currency: refund.candidateCurrency ?? refund.currency))")
                  .font(LedgerFont.monoMeta)
                  .foregroundStyle(DesignTokens.textTertiary)
              }
            }
          }
          .padding(DesignTokens.Spacing.sm)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(DesignTokens.bgSubtle, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous))

          HStack(spacing: DesignTokens.Spacing.sm) {
            Button("确认匹配原单") {
              guard let scope = authStore.currentScope, let spaceID = authStore.activeSession?.activeSpaceID else { return }
              Task {
                if await store.linkOrphanRefund(
                  refundID: refund.id,
                  expectedVersion: refund.version,
                  orderItemID: candidateID,
                  boundScope: scope,
                  boundSpaceID: spaceID
                ) {
                  appModel.showToast("退款已匹配至原消费。", forScope: scope, spaceID: spaceID)
                }
              }
            }
            .buttonStyle(LedgerPrimaryButtonStyle())

            Button("选其他消费") {
              linkingRefund = refund
            }
            .buttonStyle(LedgerSecondaryButtonStyle())

            Button("驳回候选") {
              guard let scope = authStore.currentScope, let spaceID = authStore.activeSession?.activeSpaceID else { return }
              Task {
                if await store.rejectRefundCandidate(
                  refundID: refund.id,
                  expectedVersion: refund.version,
                  boundScope: scope,
                  boundSpaceID: spaceID
                ) {
                  appModel.showToast("已驳回候选匹配。", forScope: scope, spaceID: spaceID)
                }
              }
            }
            .buttonStyle(LedgerSecondaryButtonStyle())
          }
        } else {
          HStack(spacing: DesignTokens.Spacing.sm) {
            Button("匹配原消费") {
              linkingRefund = refund
            }
            .buttonStyle(LedgerPrimaryButtonStyle())

            Button("确认为无原单退款") {
              guard let scope = authStore.currentScope, let spaceID = authStore.activeSession?.activeSpaceID else { return }
              Task {
                if await store.confirmOrphanRefund(
                  refundID: refund.id,
                  expectedVersion: refund.version,
                  boundScope: scope,
                  boundSpaceID: spaceID
                ) {
                  appModel.showToast("已确认为无原单退款。", forScope: scope, spaceID: spaceID)
                }
              }
            }
            .buttonStyle(LedgerSecondaryButtonStyle())
          }
        }
      }
    }
  }

  private func incomeCard(_ income: ReviewQueueIncomeDTO) -> some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        HStack(alignment: .top) {
          VStack(alignment: .leading, spacing: 3) {
            Text(income.title ?? income.counterpartyName ?? "待核收入")
              .font(LedgerFont.rowTitle)
              .foregroundStyle(DesignTokens.textPrimary)
            Text("\(income.receivedOn) · \(income.categoryName) · v\(income.version)")
              .font(LedgerFont.monoMeta)
              .foregroundStyle(DesignTokens.textSecondary)
          }
          Spacer()
          Text("+\(MoneyFormatter.format(income.amountCents, currency: income.currency))")
            .font(LedgerFont.rowAmount)
            .foregroundStyle(DesignTokens.success)
        }
        Button("补齐入账资金账户") {
          completingIncome = income
        }
        .buttonStyle(LedgerPrimaryButtonStyle())
      }
    }
  }

  private func conflictCard(_ conflict: ReviewQueueSourceConflictDTO) -> some View {
    LedgerCard(topAccent: DesignTokens.danger) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        HStack(alignment: .top) {
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
              Text(conflict.counterpartyName ?? "来源冲突记录")
                .font(LedgerFont.rowTitle)
                .foregroundStyle(DesignTokens.textPrimary)
              LedgerBadge(conflict.sourcePlatform, tone: .danger)
            }
            Text("\(conflict.occurredOn) · v\(conflict.version)")
              .font(LedgerFont.monoMeta)
              .foregroundStyle(DesignTokens.textSecondary)
            if let reason = conflict.dispositionReason, !reason.isEmpty {
              Text("冲突原因：\(reason)")
                .font(LedgerFont.secondary)
                .foregroundStyle(DesignTokens.danger)
            }
          }
          Spacer()
          Text(MoneyFormatter.format(conflict.amountCents, currency: conflict.currency))
            .font(LedgerFont.rowAmount)
            .foregroundStyle(DesignTokens.textPrimary)
        }

        if let target = conflict.primaryPaymentTarget, let existingAmt = target.paymentAmountCents {
          HStack(spacing: DesignTokens.Spacing.md) {
            VStack(alignment: .leading, spacing: 2) {
              Text("账内现有付款")
                .font(LedgerFont.meta)
                .foregroundStyle(DesignTokens.textTertiary)
              Text(MoneyFormatter.format(existingAmt, currency: conflict.currency))
                .font(LedgerFont.rowAmount)
                .foregroundStyle(DesignTokens.textPrimary)
            }
            Image(systemName: "arrow.right")
              .foregroundStyle(DesignTokens.textTertiary)
            VStack(alignment: .leading, spacing: 2) {
              Text("新导入账单行")
                .font(LedgerFont.meta)
                .foregroundStyle(DesignTokens.textTertiary)
              Text(MoneyFormatter.format(conflict.amountCents, currency: conflict.currency))
                .font(LedgerFont.rowAmount)
                .foregroundStyle(DesignTokens.warning)
            }
          }
          .padding(DesignTokens.Spacing.sm)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(DesignTokens.bgSubtle, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous))
        }

        HStack(spacing: DesignTokens.Spacing.sm) {
          Button("保留现有记录") {
            guard let scope = authStore.currentScope, let spaceID = authStore.activeSession?.activeSpaceID else { return }
            Task {
              if await store.resolveSourceConflict(
                sourceRecordID: conflict.id,
                resolution: "keep_existing",
                expectedVersion: conflict.version,
                reason: "保留账内现有记录",
                boundScope: scope,
                boundSpaceID: spaceID
              ) {
                appModel.showToast("已保留现有记录并清除冲突。", forScope: scope, spaceID: spaceID)
              }
            }
          }
          .buttonStyle(LedgerSecondaryButtonStyle())

          if conflict.canApplyIncoming {
            Button("采用新账单") {
              resolvingConflict = conflict
            }
            .buttonStyle(LedgerPrimaryButtonStyle())
          }
        }
      }
    }
  }

  private func reimbursementAlertCard(_ reimb: ReviewQueueReimbursementDTO) -> some View {
    LedgerCard(topAccent: DesignTokens.warning) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text(reimb.title)
              .font(LedgerFont.rowTitle)
              .foregroundStyle(DesignTokens.textPrimary)
            Text("申报人：\(reimb.claimantDisplayName) · 状态：\(reimb.status)")
              .font(LedgerFont.meta)
              .foregroundStyle(DesignTokens.textSecondary)
          }
          Spacer()
          if reimb.overReimbursedBaseCents > 0 {
            LedgerBadge(
              "超报 \(MoneyFormatter.format(reimb.overReimbursedBaseCents, currency: reimb.baseCurrency))",
              tone: .danger,
              monospaced: true
            )
          } else {
            LedgerBadge("超额申报预警", tone: .warning)
          }
        }

        Text(reimb.guidance)
          .font(LedgerFont.secondary)
          .foregroundStyle(DesignTokens.textSecondary)

        if let onOpenReimbursements {
          Button("前往报销管理处理") {
            onOpenReimbursements()
          }
          .buttonStyle(LedgerSecondaryButtonStyle())
        }
      }
    }
  }
}

// MARK: - Bound Review Action Sheets

private struct ResolveOrderItemSheet: View {
  @Bindable var appModel: LedgerAppModel
  let item: ReviewQueueOrderItemDTO
  @Environment(\.dismiss) private var dismiss

  @State private var titleText: String
  @State private var categoryID: String
  @State private var accountingType: AccountingType
  @State private var createFixedAsset: Bool = true
  @State private var noteText: String

  private let boundScope: SessionScope?
  private let boundSpaceID: String?

  init(appModel: LedgerAppModel, item: ReviewQueueOrderItemDTO) {
    self.appModel = appModel
    self.item = item
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID
    _titleText = State(initialValue: item.title)
    _categoryID = State(initialValue: item.categoryID)
    _accountingType = State(initialValue: item.accountingType)
    _noteText = State(initialValue: item.note ?? "")
  }

  private var isBoundValid: Bool {
    guard let boundScope, let boundSpaceID else { return false }
    return appModel.authStore.isCurrentScope(boundScope)
      && appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
  }

  var body: some View {
    NavigationStack {
      Form {
        Section("消费明细") {
          TextField("消费标题", text: $titleText)
          Picker("支出分类", selection: $categoryID) {
            ForEach(FlatCategoryOption.flatten(appModel.overviewStore.dictionaries.expenseCategories)) { opt in
              Text(opt.displayLabel).tag(opt.id)
            }
          }
          Picker("消费口径", selection: $accountingType) {
            ForEach(AccountingType.allCases) { type in
              Text(type.label).tag(type)
            }
          }
          if accountingType == .assetPurchase {
            Toggle("自动建档固定资产", isOn: $createFixedAsset)
          }
          TextField("备注（可选）", text: $noteText)
        }
        Section("核对信息") {
          LabeledContent("实付本位币", value: MoneyFormatter.format(item.allocatedBaseCents, currency: item.baseCurrency))
            .monospacedDigit()
          LabeledContent("所属支付版本", value: "v\(item.paymentVersion)")
            .monospacedDigit()
        }
      }
      .navigationTitle("核对消费明细")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: PlatformToolbarRole.confirmation.placement) {
          Button("确认核对") {
            guard isBoundValid, let boundScope, let boundSpaceID else {
              dismiss()
              return
            }
            let req = ResolveOrderItemRequest(
              orderItemID: item.orderItemID,
              title: titleText.trimmingCharacters(in: .whitespacesAndNewlines),
              categoryID: categoryID,
              accountingType: accountingType,
              createFixedAsset: accountingType == .assetPurchase ? createFixedAsset : nil,
              note: noteText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : noteText.trimmingCharacters(in: .whitespacesAndNewlines),
              expectedPaymentVersion: item.paymentVersion
            )
            Task {
              if await appModel.reviewQueueStore.resolveOrderItem(
                req,
                boundScope: boundScope,
                boundSpaceID: boundSpaceID
              ) {
                appModel.showToast("明细已确认核对。", forScope: boundScope, spaceID: boundSpaceID)
                dismiss()
              }
            }
          }
          .fontWeight(.semibold)
          .disabled(titleText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || appModel.reviewQueueStore.isSubmitting)
        }
      }
      .onChange(of: appModel.modalResetGeneration) { _, _ in dismiss() }
    }
    #if os(macOS)
    .frame(minWidth: 440, minHeight: 360)
    #else
    .presentationDetents([.medium, .large])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }
}

private struct AdjustFrozenAllocationSheet: View {
  @Bindable var appModel: LedgerAppModel
  let item: ReviewQueueOrderItemDTO
  @Environment(\.dismiss) private var dismiss

  @State private var baseAmountText: String
  @State private var reasonText: String = ""
  @State private var validationError: String?

  private let boundScope: SessionScope?
  private let boundSpaceID: String?

  init(appModel: LedgerAppModel, item: ReviewQueueOrderItemDTO) {
    self.appModel = appModel
    self.item = item
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID
    _baseAmountText = State(initialValue: MoneyFormatter.centsToDecimalInput(item.allocatedBaseCents))
  }

  var body: some View {
    NavigationStack {
      Form {
        if let validationError {
          Text(validationError).foregroundStyle(DesignTokens.danger)
        }
        Section("冻结分摊显式调整") {
          TextField("调整后本位币金额（\(item.baseCurrency)）", text: $baseAmountText)
            .ledgerNumericKeyboard()
          TextField("调整原因（必填）", text: $reasonText)
        }
      }
      .navigationTitle("调整冻结分摊")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: PlatformToolbarRole.confirmation.placement) {
          Button("提交调整") {
            guard let boundScope, let boundSpaceID,
                  appModel.authStore.isCurrentScope(boundScope),
                  appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
            else {
              dismiss()
              return
            }
            let reason = reasonText.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !reason.isEmpty else {
              validationError = "请填写审计调整原因。"
              return
            }
            do {
              let cents = try MoneyFormatter.parseMajorToCents(baseAmountText, allowNegative: false, allowZero: true)
              let req = AdjustFrozenAllocationRequest(
                orderItemID: item.orderItemID,
                allocatedOrderCents: item.orderCurrency == item.baseCurrency ? cents : nil,
                allocatedPaymentCents: item.paymentCurrency == item.baseCurrency ? cents : nil,
                allocatedBaseCents: cents,
                reason: reason,
                expectedPaymentVersion: item.paymentVersion
              )
              Task {
                if await appModel.reviewQueueStore.adjustFrozenAllocation(
                  req,
                  boundScope: boundScope,
                  boundSpaceID: boundSpaceID
                ) {
                  appModel.showToast("已记录冻结分摊调整。", forScope: boundScope, spaceID: boundSpaceID)
                  dismiss()
                }
              }
            } catch {
              validationError = error.localizedDescription
            }
          }
          .fontWeight(.semibold)
        }
      }
      .onChange(of: appModel.modalResetGeneration) { _, _ in dismiss() }
    }
    #if os(macOS)
    .frame(minWidth: 420, minHeight: 280)
    #else
    .presentationDetents([.medium])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }
}

private struct SinglePaymentFundingSheet: View {
  @Bindable var appModel: LedgerAppModel
  let payment: ReviewQueuePaymentDTO
  @Environment(\.dismiss) private var dismiss

  @State private var fundingAccountID: String = ""
  @State private var noteText: String = ""

  private let boundScope: SessionScope?
  private let boundSpaceID: String?

  init(appModel: LedgerAppModel, payment: ReviewQueuePaymentDTO) {
    self.appModel = appModel
    self.payment = payment
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID
  }

  var body: some View {
    let matchingAccounts = appModel.overviewStore.dictionaries.fundingAccounts.filter { $0.currency == payment.currency }
    NavigationStack {
      Form {
        Section("付款信息") {
          LabeledContent("支付金额", value: MoneyFormatter.format(payment.amountCents, currency: payment.currency))
            .monospacedDigit()
          LabeledContent("日期", value: payment.paidOn)
            .monospacedDigit()
        }
        Section("选择资金账户（\(payment.currency)）") {
          Picker("资金账户", selection: $fundingAccountID) {
            Text("请选择账户").tag("")
            ForEach(matchingAccounts) { acct in
              Text(acct.name).tag(acct.id)
            }
          }
          TextField("核对说明（可选）", text: $noteText)
        }
      }
      .navigationTitle("补齐资金账户")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: PlatformToolbarRole.confirmation.placement) {
          Button("确认") {
            guard let boundScope, let boundSpaceID,
                  appModel.authStore.isCurrentScope(boundScope),
                  appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
            else {
              dismiss()
              return
            }
            Task {
              let cleanNote = noteText.trimmingCharacters(in: .whitespacesAndNewlines)
              if await appModel.reviewQueueStore.completePaymentFunding(
                paymentID: payment.paymentID,
                expectedVersion: payment.version,
                fundingAccountID: fundingAccountID,
                reconcileNote: cleanNote.isEmpty ? nil : cleanNote,
                boundScope: boundScope,
                boundSpaceID: boundSpaceID
              ) {
                appModel.showToast("付款资金账户已补齐。", forScope: boundScope, spaceID: boundSpaceID)
                dismiss()
              }
            }
          }
          .fontWeight(.semibold)
          .disabled(fundingAccountID.isEmpty || appModel.reviewQueueStore.isSubmitting)
        }
      }
      .onAppear {
        if fundingAccountID.isEmpty {
          fundingAccountID = matchingAccounts.first?.id ?? ""
        }
      }
      .onChange(of: appModel.modalResetGeneration) { _, _ in dismiss() }
    }
    #if os(macOS)
    .frame(minWidth: 420, minHeight: 300)
    #else
    .presentationDetents([.medium])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }
}

private struct ConfirmPaymentReconciledSheet: View {
  @Bindable var appModel: LedgerAppModel
  let payment: ReviewQueuePaymentDTO
  @Environment(\.dismiss) private var dismiss

  @State private var reasonText: String = "已人工核对差额与优惠构成"

  private let boundScope: SessionScope?
  private let boundSpaceID: String?

  init(appModel: LedgerAppModel, payment: ReviewQueuePaymentDTO) {
    self.appModel = appModel
    self.payment = payment
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID
  }

  var body: some View {
    NavigationStack {
      Form {
        Section("人工核平说明") {
          TextField("请填写核平依据", text: $reasonText)
        }
      }
      .navigationTitle("确认付款已核平")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: PlatformToolbarRole.confirmation.placement) {
          Button("确认核平") {
            guard let boundScope, let boundSpaceID,
                  appModel.authStore.isCurrentScope(boundScope),
                  appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
            else {
              dismiss()
              return
            }
            Task {
              if await appModel.reviewQueueStore.confirmPaymentReconciled(
                paymentID: payment.paymentID,
                expectedVersion: payment.version,
                reason: reasonText,
                boundScope: boundScope,
                boundSpaceID: boundSpaceID
              ) {
                appModel.showToast("付款已标记为核平。", forScope: boundScope, spaceID: boundSpaceID)
                dismiss()
              }
            }
          }
          .fontWeight(.semibold)
          .disabled(reasonText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }
      .onChange(of: appModel.modalResetGeneration) { _, _ in dismiss() }
    }
    #if os(macOS)
    .frame(minWidth: 400, minHeight: 220)
    #else
    .presentationDetents([.medium])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }
}

private struct LinkRefundOrderItemSheet: View {
  @Bindable var appModel: LedgerAppModel
  let refund: ReviewQueueRefundDTO
  @Environment(\.dismiss) private var dismiss

  @State private var searchText: String = ""
  @State private var selectedItemID: String = ""

  private let boundScope: SessionScope?
  private let boundSpaceID: String?

  init(appModel: LedgerAppModel, refund: ReviewQueueRefundDTO) {
    self.appModel = appModel
    self.refund = refund
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID
  }

  private var matchingItems: [LedgerItemDTO] {
    let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return appModel.overviewStore.items.filter { item in
      guard item.orderCurrency == refund.currency else { return false }
      if q.isEmpty { return true }
      return item.title.lowercased().contains(q) || item.merchantName.lowercased().contains(q)
    }
  }

  var body: some View {
    NavigationStack {
      List {
        Section {
          TextField("按商户或商品搜索原消费", text: $searchText)
        }
        Section("可选消费明细（\(refund.currency)）") {
          if matchingItems.isEmpty {
            Text("当前总览已加载的消费明细中暂无匹配项，可先在总览扩大周期后重试。")
              .font(LedgerFont.secondary)
              .foregroundStyle(DesignTokens.textTertiary)
          } else {
            ForEach(matchingItems) { item in
              Button {
                selectedItemID = item.id
              } label: {
                HStack {
                  VStack(alignment: .leading, spacing: 2) {
                    Text(item.title)
                      .font(LedgerFont.rowTitle)
                      .foregroundStyle(DesignTokens.textPrimary)
                    Text("\(item.paidOn) · \(item.merchantName)")
                      .font(LedgerFont.monoMeta)
                      .foregroundStyle(DesignTokens.textSecondary)
                  }
                  Spacer()
                  Text(MoneyFormatter.format(item.allocatedOrderCents, currency: item.orderCurrency))
                    .font(LedgerFont.rowAmount)
                    .foregroundStyle(DesignTokens.textPrimary)
                  if selectedItemID == item.id {
                    Image(systemName: "checkmark.circle.fill")
                      .foregroundStyle(DesignTokens.brand)
                  }
                }
              }
              .buttonStyle(.plain)
            }
          }
        }
      }
      .navigationTitle("匹配原消费")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: PlatformToolbarRole.confirmation.placement) {
          Button("确认关联") {
            guard let boundScope, let boundSpaceID,
                  appModel.authStore.isCurrentScope(boundScope),
                  appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
            else {
              dismiss()
              return
            }
            Task {
              if await appModel.reviewQueueStore.linkOrphanRefund(
                refundID: refund.id,
                expectedVersion: refund.version,
                orderItemID: selectedItemID,
                boundScope: boundScope,
                boundSpaceID: boundSpaceID
              ) {
                appModel.showToast("退款已匹配至选定消费。", forScope: boundScope, spaceID: boundSpaceID)
                dismiss()
              }
            }
          }
          .fontWeight(.semibold)
          .disabled(selectedItemID.isEmpty)
        }
      }
      .onChange(of: appModel.modalResetGeneration) { _, _ in dismiss() }
    }
    #if os(macOS)
    .frame(minWidth: 460, minHeight: 420)
    #else
    .presentationDetents([.large])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }
}

private struct CompleteIncomeAccountSheet: View {
  @Bindable var appModel: LedgerAppModel
  let income: ReviewQueueIncomeDTO
  @Environment(\.dismiss) private var dismiss

  @State private var accountID: String = ""

  private let boundScope: SessionScope?
  private let boundSpaceID: String?

  init(appModel: LedgerAppModel, income: ReviewQueueIncomeDTO) {
    self.appModel = appModel
    self.income = income
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID
  }

  var body: some View {
    let matching = appModel.overviewStore.dictionaries.fundingAccounts.filter { $0.currency == income.currency }
    NavigationStack {
      Form {
        Section("收入信息") {
          LabeledContent("金额", value: MoneyFormatter.format(income.amountCents, currency: income.currency))
            .monospacedDigit()
          LabeledContent("日期", value: income.receivedOn)
            .monospacedDigit()
        }
        Section("选择入账账户（\(income.currency)）") {
          Picker("入账资金账户", selection: $accountID) {
            Text("请选择账户").tag("")
            ForEach(matching) { acct in
              Text(acct.name).tag(acct.id)
            }
          }
        }
      }
      .navigationTitle("补齐收入账户")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: PlatformToolbarRole.confirmation.placement) {
          Button("确认") {
            guard let boundScope, let boundSpaceID,
                  appModel.authStore.isCurrentScope(boundScope),
                  appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
            else {
              dismiss()
              return
            }
            Task {
              if await appModel.reviewQueueStore.completeIncomeAccount(
                incomeID: income.id,
                destinationAccountID: accountID,
                expectedVersion: income.version,
                boundScope: boundScope,
                boundSpaceID: boundSpaceID
              ) {
                appModel.showToast("收入入账账户已补齐。", forScope: boundScope, spaceID: boundSpaceID)
                dismiss()
              }
            }
          }
          .fontWeight(.semibold)
          .disabled(accountID.isEmpty)
        }
      }
      .onAppear {
        if accountID.isEmpty { accountID = matching.first?.id ?? "" }
      }
      .onChange(of: appModel.modalResetGeneration) { _, _ in dismiss() }
    }
    #if os(macOS)
    .frame(minWidth: 400, minHeight: 260)
    #else
    .presentationDetents([.medium])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }
}

private struct ResolveSourceConflictSheet: View {
  @Bindable var appModel: LedgerAppModel
  let conflict: ReviewQueueSourceConflictDTO
  @Environment(\.dismiss) private var dismiss

  @State private var reasonText: String = "以新导入账单为准"

  private let boundScope: SessionScope?
  private let boundSpaceID: String?

  init(appModel: LedgerAppModel, conflict: ReviewQueueSourceConflictDTO) {
    self.appModel = appModel
    self.conflict = conflict
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID
  }

  var body: some View {
    NavigationStack {
      Form {
        Section("采用新账单原因") {
          TextField("请填写冲突裁决说明", text: $reasonText)
        }
      }
      .navigationTitle("采用新账单")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: PlatformToolbarRole.confirmation.placement) {
          Button("确认采用") {
            guard let boundScope, let boundSpaceID,
                  appModel.authStore.isCurrentScope(boundScope),
                  appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
            else {
              dismiss()
              return
            }
            Task {
              if await appModel.reviewQueueStore.resolveSourceConflict(
                sourceRecordID: conflict.id,
                resolution: "apply_incoming",
                expectedVersion: conflict.version,
                expectedPaymentVersion: conflict.primaryPaymentTarget?.paymentVersion,
                reason: reasonText.trimmingCharacters(in: .whitespacesAndNewlines),
                boundScope: boundScope,
                boundSpaceID: boundSpaceID
              ) {
                appModel.showToast("已采用新账单并更新记录。", forScope: boundScope, spaceID: boundSpaceID)
                dismiss()
              }
            }
          }
          .fontWeight(.semibold)
          .disabled(reasonText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }
      .onChange(of: appModel.modalResetGeneration) { _, _ in dismiss() }
    }
    #if os(macOS)
    .frame(minWidth: 400, minHeight: 220)
    #else
    .presentationDetents([.medium])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }
}
