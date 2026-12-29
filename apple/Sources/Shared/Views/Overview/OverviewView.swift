import SwiftUI

public struct OverviewView: View {
  @Bindable public var appModel: LedgerAppModel
  public let onOpenReviewQueue: () -> Void

  @State private var isFilterSheetPresented = false
  @FocusState private var isSearchFocused: Bool

  public init(appModel: LedgerAppModel, onOpenReviewQueue: @escaping () -> Void) {
    self.appModel = appModel
    self.onOpenReviewQueue = onOpenReviewQueue
  }

  private var overviewStore: OverviewStore { appModel.overviewStore }
  private var outboxCoordinator: OutboxCoordinator { appModel.outboxCoordinator }
  private var authStore: AuthSessionStore { appModel.authStore }
  private var baseCurrency: String { overviewStore.activeSpace?.baseCurrency ?? "CNY" }

  public var body: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
        statusBanners
        periodAndSearchControls

        if overviewStore.isInitialLoading && !overviewStore.hasAnyLoadedData {
          skeletonSection
        } else if let summary = overviewStore.summary {
          kpiSection(summary)
          SpendingChartsSection(
            summary: summary,
            dailyTrend: overviewStore.dailySpendingTrend,
            selectedCategoryID: overviewStore.filter.categoryID,
            onSelectCategory: { categoryID in
              Task { await overviewStore.toggleCategoryFilter(categoryID) }
            }
          )
          if !summary.creditCardCycles.isEmpty {
            creditCardCyclesSection(summary.creditCardCycles)
          }
          ledgerStreamSection
        } else if let error = overviewStore.refreshBannerError {
          ContentUnavailableView {
            Label("加载总览失败", systemImage: "wifi.exclamationmark")
          } description: {
            Text(error)
          } actions: {
            Button("重试") {
              Task { await overviewStore.refresh(includeDictionaries: true) }
            }
            .buttonStyle(LedgerPrimaryButtonStyle())
          }
          .padding(.vertical, 36)
        } else {
          ContentUnavailableView {
            Label("暂无账本数据", systemImage: "tray")
          } description: {
            Text("点右上角「+」随手记下第一笔收支。")
          } actions: {
            Button("+ 记一笔") {
              appModel.openQuickRecord()
            }
            .buttonStyle(LedgerPrimaryButtonStyle())
          }
          .padding(.vertical, 36)
        }
      }
      .padding(DesignTokens.Spacing.lg)
      .frame(maxWidth: 1180)
      .frame(maxWidth: .infinity)
    }
    .ledgerCanvasBackground()
    .overlay(alignment: .top) {
      LedgerTopProgressBar(isActive: overviewStore.isRefreshing)
    }
    .refreshable {
      await overviewStore.refresh(includeDictionaries: false)
    }
    .sheet(isPresented: $isFilterSheetPresented) {
      OverviewFilterSheet(overviewStore: overviewStore)
        .ledgerPrivacyProtected(authStore: authStore)
    }
    .onChange(of: authStore.shouldObscureContent) { _, obscured in
      // R2 P1-3: Dismiss filter sheet immediately when privacy mask or biometric lock activates.
      if obscured {
        isFilterSheetPresented = false
      }
    }
    .onChange(of: authStore.activeSession?.activeSpaceID) { _, _ in
      isFilterSheetPresented = false
    }
    .onChange(of: appModel.searchFocusTrigger) { _, _ in
      isSearchFocused = true
    }
  }

  // MARK: - Top Banners (Outbox / Offline Cache / Review Queue)

  @ViewBuilder
  private var statusBanners: some View {
    if outboxCoordinator.unfinishedCount > 0 {
      LedgerBanner(
        tone: outboxCoordinator.hasStoppedAttentionDrafts ? .danger : .warning,
        icon: "tray.full.fill",
        title: "有 \(outboxCoordinator.unfinishedCount) 笔未提交本地草稿",
        detail: "未提交草稿绝不计入正式总览余额，请点击进入队列手动重试或核对。",
        actionTitle: "查看队列"
      ) {
        appModel.isOutboxSheetPresented = true
      }
    }

    if let error = overviewStore.refreshBannerError, overviewStore.hasAnyLoadedData {
      let cacheHint: String = {
        if let cachedAt = overviewStore.cachedAt {
          return "当前展示 \(SpaceDateHelper.formatShortDateTime(cachedAt)) 只读快照 · \(error)"
        }
        return error
      }()
      LedgerBanner(
        tone: .warning,
        icon: "wifi.slash",
        title: "离线或刷新受阻（只读快照已保留）",
        detail: cacheHint,
        actionTitle: "重试"
      ) {
        Task { await overviewStore.refresh(includeDictionaries: false) }
      }
    }

    if overviewStore.reviewBadgeCount > 0 {
      LedgerBanner(
        tone: .warning,
        icon: "checklist.checked",
        title: "有 \(overviewStore.reviewBadgeCount) 笔待核对记录",
        detail: "包含缺资金账户、估算金额或待匹配退款，核平后总览口径更准确。",
        actionTitle: "去核对"
      ) {
        onOpenReviewQueue()
      }
    }
  }

  // MARK: - Period Presets + Search + Filter

  private var periodAndSearchControls: some View {
    VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: DesignTokens.Spacing.sm) {
          ForEach([DateRangePreset.thisMonth, .lastMonth, .lastThreeMonths], id: \.self) { preset in
            let selected = overviewStore.preset == preset
            Button {
              Task { await overviewStore.applyPreset(preset) }
            } label: {
              Text(preset.label)
                .font(selected ? LedgerFont.secondary.weight(.semibold) : LedgerFont.secondary)
                .foregroundStyle(selected ? DesignTokens.brand : DesignTokens.textSecondary)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .frame(minHeight: 34)
                .background(selected ? DesignTokens.brandSoft : DesignTokens.bgSubtle, in: Capsule())
                .overlay(
                  Capsule()
                    .strokeBorder(selected ? DesignTokens.brand.opacity(0.35) : DesignTokens.borderSubtle, lineWidth: 1)
                )
            }
            .buttonStyle(.plain)
          }

          if let from = overviewStore.filter.dateFrom, let to = overviewStore.filter.dateTo {
            Text("\(from) ~ \(to)")
              .font(LedgerFont.monoMeta)
              .foregroundStyle(DesignTokens.textTertiary)
              .padding(.leading, 4)
          }
        }
      }

      HStack(spacing: DesignTokens.Spacing.sm) {
        HStack(spacing: DesignTokens.Spacing.sm) {
          Image(systemName: "magnifyingglass")
            .foregroundStyle(DesignTokens.textTertiary)
          TextField("搜索商户、消费内容或备注…", text: Binding(
            get: { overviewStore.filter.search },
            set: { next in
              overviewStore.scheduleSearch(next)
            }
          ))
          .textFieldStyle(.plain)
          .focused($isSearchFocused)
          .onSubmit {
            Task { await overviewStore.refresh(includeDictionaries: false) }
          }
          if !overviewStore.filter.search.isEmpty {
            Button {
              overviewStore.filter.search = ""
              Task { await overviewStore.refresh(includeDictionaries: false) }
            } label: {
              Image(systemName: "xmark.circle.fill")
                .foregroundStyle(DesignTokens.textTertiary)
            }
            .buttonStyle(.plain)
          }
        }
        .ledgerInputFieldStyle()

        Button {
          isFilterSheetPresented = true
        } label: {
          HStack(spacing: 4) {
            Image(systemName: "line.3.horizontal.decrease.circle")
            Text("筛选")
            if overviewStore.filter.hasActiveFilters {
              Circle()
                .fill(DesignTokens.brand)
                .frame(width: 6, height: 6)
            }
          }
        }
        .buttonStyle(LedgerSecondaryButtonStyle())
      }
    }
  }

  // MARK: - Hard-Isolated KPI Grid

  private func kpiSection(_ summary: SpendingSummaryDTO) -> some View {
    let elapsed = overviewStore.elapsedDaysInCurrentRange()
    let avgDaily = MoneyFormatter.dailyAverageCents(totalCents: summary.dailyExpenseNetBaseCents, days: elapsed)

    #if os(macOS)
    let columns = Array(repeating: GridItem(.flexible(), spacing: DesignTokens.Spacing.md), count: 4)
    #else
    let columns = Array(repeating: GridItem(.flexible(), spacing: DesignTokens.Spacing.md), count: 2)
    #endif

    return LazyVGrid(columns: columns, spacing: DesignTokens.Spacing.md) {
      LedgerMetricCard(
        title: "日常净支出",
        value: MoneyFormatter.format(summary.dailyExpenseNetBaseCents, currency: summary.baseCurrency),
        subtitle: "日均 \(MoneyFormatter.format(avgDaily, currency: summary.baseCurrency)) · \(summary.dailyItemCount) 笔",
        valueColor: DesignTokens.Domain.expense,
        topAccent: DesignTokens.brand,
        isHero: true
      )

      LedgerMetricCard(
        title: "固定资产购置",
        value: MoneyFormatter.format(summary.assetPurchaseNetBaseCents, currency: summary.baseCurrency),
        subtitle: "单列统计 · 不计入日常支出 · \(summary.assetPurchaseCount) 件",
        valueColor: DesignTokens.Domain.asset,
        topAccent: DesignTokens.Domain.asset
      )

      LedgerMetricCard(
        title: "本期收入",
        value: MoneyFormatter.format(summary.totalIncomeBaseCents, currency: summary.baseCurrency),
        subtitle: "经常性 \(MoneyFormatter.format(summary.realIncomeBaseCents, currency: summary.baseCurrency))",
        valueColor: DesignTokens.success
      )

      LedgerMetricCard(
        title: "收支结余",
        value: MoneyFormatter.format(summary.netBalanceBaseCents, currency: summary.baseCurrency, signed: true),
        subtitle: summary.reimbursementDeductionBaseCents > 0
          ? "报销抵扣 \(MoneyFormatter.format(summary.reimbursementDeductionBaseCents, currency: summary.baseCurrency))"
          : "未匹配退款 \(MoneyFormatter.format(summary.unmatchedRefundsBaseCents, currency: summary.baseCurrency))",
        valueColor: summary.netBalanceBaseCents >= 0 ? DesignTokens.success : DesignTokens.danger
      )
    }
  }

  // MARK: - Credit Card Billing Cycles

  private func creditCardCyclesSection(_ cycles: [CreditCardCycleSummaryDTO]) -> some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        Text("信用卡账单周期")
          .font(LedgerFont.sectionTitle)
          .foregroundStyle(DesignTokens.textPrimary)

        ForEach(cycles) { cycle in
          HStack(alignment: .center) {
            VStack(alignment: .leading, spacing: 2) {
              Text(cycle.accountName)
                .font(LedgerFont.rowTitle)
                .foregroundStyle(DesignTokens.textPrimary)
              Text("\(cycle.cycleStartOn) ~ \(cycle.cycleEndOn) · 账单日 \(cycle.billingDay) 号")
                .font(LedgerFont.monoMeta)
                .foregroundStyle(DesignTokens.textTertiary)
            }
            Spacer()
            VStack(alignment: .trailing, spacing: 2) {
              Text(MoneyFormatter.format(cycle.netBaseCents, currency: baseCurrency))
                .font(LedgerFont.rowAmount)
                .foregroundStyle(DesignTokens.textPrimary)
              if let dueOn = cycle.dueOn {
                Text("还款日 \(dueOn)")
                  .font(LedgerFont.monoMeta)
                  .foregroundStyle(DesignTokens.textSecondary)
              }
            }
          }
          .padding(.vertical, 4)
        }
      }
    }
  }

  // MARK: - Ledger Stream with Auto Infinite Pagination

  private var ledgerStreamSection: some View {
    LedgerCard(padding: 0) {
      VStack(alignment: .leading, spacing: 0) {
        HStack {
          Picker("流水类型", selection: Binding(
            get: { overviewStore.filter.recordType },
            set: { next in Task { await overviewStore.applyRecordType(next) } }
          )) {
            ForEach(LedgerRecordType.allCases) { kind in
              Text(kind.label).tag(kind)
            }
          }
          .pickerStyle(.segmented)
          .labelsHidden()
          .frame(maxWidth: 320)

          Spacer()

          Text("共 \(overviewStore.totalCount) 笔")
            .font(LedgerFont.monoMeta)
            .foregroundStyle(DesignTokens.textTertiary)
        }
        .padding(DesignTokens.Spacing.md)

        Divider().overlay(DesignTokens.borderSubtle)

        switch overviewStore.filter.recordType {
        case .expenses:
          expenseRowsList
        case .incomes:
          incomeRowsList
        case .orphanRefunds:
          orphanRefundRowsList
        }

        paginationFooter
      }
    }
  }

  @ViewBuilder
  private var expenseRowsList: some View {
    if overviewStore.items.isEmpty {
      emptyStreamView
    } else {
      ForEach(Array(overviewStore.items.enumerated()), id: \.element.id) { index, item in
        NavigationLink {
          LedgerItemDetailView(
            authStore: authStore,
            spaceID: overviewStore.activeSpace?.id ?? "",
            item: item
          )
        } label: {
          expenseRowView(item)
        }
        .buttonStyle(.plain)
        .onAppear {
          Task {
            await overviewStore.loadMoreIfNeeded(currentIndex: index, totalLoaded: overviewStore.items.count)
          }
        }

        if index < overviewStore.items.count - 1 {
          Divider().overlay(DesignTokens.borderSubtle).padding(.leading, DesignTokens.Spacing.md)
        }
      }
    }
  }

  private func expenseRowView(_ item: LedgerItemDTO) -> some View {
    let tz = overviewStore.activeSpace?.timezone ?? "Asia/Shanghai"
    return HStack(alignment: .center, spacing: DesignTokens.Spacing.md) {
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: DesignTokens.Spacing.sm) {
          Text(item.title)
            .font(LedgerFont.rowTitle)
            .foregroundStyle(DesignTokens.textPrimary)
            .lineLimit(1)
          if item.reconcileStatus == .needsReview {
            LedgerBadge("待核", tone: .warning)
          }
          if item.accountingType != .dailyExpense {
            LedgerBadge(
              item.accountingType.shortBadge,
              tone: item.accountingType == .assetPurchase ? .asset : .info
            )
          }
          if !item.refunds.isEmpty {
            LedgerBadge("已退 \(item.refunds.count)", tone: .refund, monospaced: true)
          }
        }

        HStack(spacing: DesignTokens.Spacing.sm) {
          Text(SpaceDateHelper.shortDisplayDate(item.paidOn, now: overviewStore.clock(), timezoneIdentifier: tz))
            .font(LedgerFont.monoMeta)
            .foregroundStyle(DesignTokens.textSecondary)
          Text("·").foregroundStyle(DesignTokens.textTertiary)
          Text(item.categoryDisplayPath)
            .font(LedgerFont.meta)
            .foregroundStyle(DesignTokens.textSecondary)
            .lineLimit(1)
          if let acct = item.fundingAccountName, !acct.isEmpty {
            Text("·").foregroundStyle(DesignTokens.textTertiary)
            Text(acct)
              .font(LedgerFont.meta)
              .foregroundStyle(DesignTokens.textTertiary)
              .lineLimit(1)
          }
        }
      }

      Spacer()

      VStack(alignment: .trailing, spacing: 2) {
        Text(MoneyFormatter.format(item.netBaseCents, currency: item.baseCurrency))
          .font(LedgerFont.rowAmount)
          .foregroundStyle(DesignTokens.textPrimary)
        if item.refundedPrincipalBaseCents > 0 {
          Text(MoneyFormatter.format(item.allocatedBaseCents, currency: item.baseCurrency))
            .font(LedgerFont.monoMeta)
            .strikethrough()
            .foregroundStyle(DesignTokens.textTertiary)
        }
      }

      Image(systemName: "chevron.right")
        .font(.caption.weight(.semibold))
        .foregroundStyle(DesignTokens.textTertiary)
    }
    .padding(.horizontal, DesignTokens.Spacing.md)
    .padding(.vertical, 11)
    .contentShape(Rectangle())
  }

  @ViewBuilder
  private var incomeRowsList: some View {
    if overviewStore.incomes.isEmpty {
      emptyStreamView
    } else {
      ForEach(Array(overviewStore.incomes.enumerated()), id: \.element.id) { index, income in
        HStack {
          VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: DesignTokens.Spacing.sm) {
              Text(income.title ?? income.counterpartyName ?? "收入")
                .font(LedgerFont.rowTitle)
                .foregroundStyle(DesignTokens.textPrimary)
              LedgerBadge(income.incomeTypeLabel, tone: .success)
              if income.reconcileStatus == .needsReview {
                LedgerBadge("待核", tone: .warning)
              }
            }
            HStack(spacing: DesignTokens.Spacing.sm) {
              if let date = income.receivedOn {
                Text(date).font(LedgerFont.monoMeta).foregroundStyle(DesignTokens.textSecondary)
              }
              Text(income.categoryName).font(LedgerFont.meta).foregroundStyle(DesignTokens.textTertiary)
            }
          }
          Spacer()
          Text(MoneyFormatter.format(income.baseAmountCents, currency: baseCurrency, signed: true))
            .font(LedgerFont.rowAmount)
            .foregroundStyle(DesignTokens.success)
        }
        .padding(.horizontal, DesignTokens.Spacing.md)
        .padding(.vertical, 11)
        .onAppear {
          Task {
            await overviewStore.loadMoreIfNeeded(currentIndex: index, totalLoaded: overviewStore.incomes.count)
          }
        }
        if index < overviewStore.incomes.count - 1 {
          Divider().overlay(DesignTokens.borderSubtle).padding(.leading, DesignTokens.Spacing.md)
        }
      }
    }
  }

  @ViewBuilder
  private var orphanRefundRowsList: some View {
    if overviewStore.orphanRefunds.isEmpty {
      emptyStreamView
    } else {
      ForEach(Array(overviewStore.orphanRefunds.enumerated()), id: \.element.id) { index, refund in
        HStack {
          VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: DesignTokens.Spacing.sm) {
              Text(refund.counterpartyName ?? refund.candidateTitle ?? "待核退款")
                .font(LedgerFont.rowTitle)
                .foregroundStyle(DesignTokens.textPrimary)
              LedgerBadge(refund.matchStatus == "candidate" ? "候选匹配" : "未匹配", tone: .refund)
            }
            Text(refund.refundedOn)
              .font(LedgerFont.monoMeta)
              .foregroundStyle(DesignTokens.textSecondary)
          }
          Spacer()
          Text("+\(MoneyFormatter.format(refund.baseAmountCents, currency: baseCurrency))")
            .font(LedgerFont.rowAmount)
            .foregroundStyle(DesignTokens.Domain.refund)
        }
        .padding(.horizontal, DesignTokens.Spacing.md)
        .padding(.vertical, 11)
        .onAppear {
          Task {
            await overviewStore.loadMoreIfNeeded(currentIndex: index, totalLoaded: overviewStore.orphanRefunds.count)
          }
        }
        if index < overviewStore.orphanRefunds.count - 1 {
          Divider().overlay(DesignTokens.borderSubtle).padding(.leading, DesignTokens.Spacing.md)
        }
      }
    }
  }

  private var emptyStreamView: some View {
    VStack(spacing: DesignTokens.Spacing.sm) {
      if overviewStore.filter.hasActiveFilters {
        ContentUnavailableView.search(text: overviewStore.filter.search)
        Button("清除全部筛选") {
          Task { await overviewStore.clearAllFilters() }
        }
        .buttonStyle(LedgerSecondaryButtonStyle())
      } else {
        Text("当前周期下暂无\(overviewStore.filter.recordType.label)。")
          .font(LedgerFont.secondary)
          .foregroundStyle(DesignTokens.textTertiary)
      }
    }
    .frame(maxWidth: .infinity)
    .padding(.vertical, DesignTokens.Spacing.xxl)
  }

  @ViewBuilder
  private var paginationFooter: some View {
    if overviewStore.isLoadingMore {
      HStack(spacing: DesignTokens.Spacing.sm) {
        ProgressView().controlSize(.small)
        Text("正在加载更多…")
          .font(LedgerFont.meta)
          .foregroundStyle(DesignTokens.textTertiary)
      }
      .frame(maxWidth: .infinity)
      .padding(.vertical, DesignTokens.Spacing.md)
    } else if let loadMoreError = overviewStore.loadMoreError {
      Button("加载更多失败（\(loadMoreError)）· 点此重试") {
        Task { await overviewStore.loadMore() }
      }
      .font(LedgerFont.meta.weight(.semibold))
      .foregroundStyle(DesignTokens.danger)
      .buttonStyle(.plain)
      .frame(maxWidth: .infinity)
      .padding(.vertical, DesignTokens.Spacing.md)
    } else if !overviewStore.hasMore && overviewStore.totalCount > 0 {
      Text("已显示全部 \(overviewStore.totalCount) 项")
        .font(LedgerFont.monoMeta)
        .foregroundStyle(DesignTokens.textTertiary)
        .frame(maxWidth: .infinity)
        .padding(.vertical, DesignTokens.Spacing.md)
    }
  }

  private var skeletonSection: some View {
    VStack(spacing: DesignTokens.Spacing.md) {
      HStack(spacing: DesignTokens.Spacing.md) {
        LedgerSkeletonBlock(height: 92)
        LedgerSkeletonBlock(height: 92)
      }
      LedgerSkeletonBlock(height: 180)
      LedgerSkeletonBlock(height: 220)
    }
  }
}

private struct OverviewFilterSheet: View {
  @Bindable var overviewStore: OverviewStore
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      Form {
        Section("统计口径") {
          Picker("报销抵扣口径", selection: $overviewStore.filter.reimbursementBasis) {
            ForEach(ReimbursementBasis.allCases) { basis in
              Text(basis.label).tag(basis)
            }
          }
          Toggle("排除待核对记录", isOn: $overviewStore.filter.excludeNeedsReview)
        }

        Section("交易筛选") {
          Picker("消费口径", selection: $overviewStore.filter.accountingType) {
            Text("全部口径").tag(AccountingType?.none)
            ForEach(AccountingType.allCases) { type in
              Text(type.label).tag(AccountingType?.some(type))
            }
          }

          Picker("支出分类", selection: $overviewStore.filter.categoryID) {
            Text("全部分类").tag(String?.none)
            ForEach(FlatCategoryOption.flatten(overviewStore.dictionaries.expenseCategories)) { opt in
              Text(opt.displayLabel).tag(String?.some(opt.id))
            }
          }

          Picker("资金账户", selection: $overviewStore.filter.fundingAccountID) {
            Text("全部资金账户").tag(String?.none)
            ForEach(overviewStore.dictionaries.fundingAccounts) { acct in
              Text("\(acct.name) (\(acct.currency))").tag(String?.some(acct.id))
            }
          }
        }
      }
      .navigationTitle("筛选条件")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("重置") {
            Task {
              await overviewStore.clearAllFilters()
              dismiss()
            }
          }
        }
        ToolbarItem(placement: PlatformToolbarRole.confirmation.placement) {
          Button("应用") {
            Task {
              await overviewStore.refresh(includeDictionaries: false)
              dismiss()
            }
          }
          .fontWeight(.semibold)
        }
      }
    }
    #if os(macOS)
    .frame(minWidth: 420, minHeight: 340)
    #else
    .presentationDetents([.medium, .large])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }
}
