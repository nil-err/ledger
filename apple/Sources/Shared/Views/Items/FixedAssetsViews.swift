import SwiftUI

public struct FixedAssetsListView: View {
  @Bindable public var appModel: LedgerAppModel
  public let embedsOwnTitle: Bool

  @State private var isCreateSheetPresented = false
  @FocusState private var isSearchFocused: Bool

  public init(appModel: LedgerAppModel, embedsOwnTitle: Bool = true) {
    self.appModel = appModel
    self.embedsOwnTitle = embedsOwnTitle
  }

  private var store: FixedAssetsStore { appModel.fixedAssetsStore }
  private var authStore: AuthSessionStore { appModel.authStore }
  private var currentSpaceID: String { authStore.activeSession?.activeSpace?.id ?? "" }
  private var baseCurrency: String { authStore.activeSession?.activeSpace?.baseCurrency ?? "CNY" }

  public var body: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
        if let err = store.errorMessage {
          LedgerBanner(tone: .danger, icon: "exclamationmark.triangle.fill", title: "固定资产提示", detail: err, actionTitle: "重试") {
            Task { await store.refresh() }
          }
        }

        kpiGrid
        filterControls

        if store.isLoading && store.assets.isEmpty {
          VStack(spacing: DesignTokens.Spacing.md) {
            LedgerSkeletonBlock(height: 84)
            LedgerSkeletonBlock(height: 84)
          }
        } else if store.filteredAssets.isEmpty {
          LedgerCard {
            ContentUnavailableView {
              Label(store.assets.isEmpty ? "暂无固定资产" : "无匹配资产", systemImage: "laptopcomputer")
            } description: {
              Text(store.assets.isEmpty ? "补录已有耐用品或在「+ 记一笔」选择固定资产购置自动建档。" : "尝试清除搜索词或切换状态筛选。")
            } actions: {
              Button("+ 补录旧物") {
                isCreateSheetPresented = true
              }
              .buttonStyle(LedgerPrimaryButtonStyle())
            }
            .padding(.vertical, DesignTokens.Spacing.lg)
          }
        } else {
          VStack(spacing: DesignTokens.Spacing.md) {
            ForEach(store.filteredAssets) { asset in
              NavigationLink {
                FixedAssetDetailView(appModel: appModel, initialAsset: asset)
              } label: {
                assetRowCard(asset)
              }
              .buttonStyle(.plain)
            }
          }
        }
      }
      .padding(DesignTokens.Spacing.lg)
      .frame(maxWidth: 1080)
      .frame(maxWidth: .infinity)
    }
    .ledgerCanvasBackground()
    .overlay(alignment: .top) {
      LedgerTopProgressBar(isActive: store.isLoading || store.isSubmitting)
    }
    .modifier(OptionalNavigationTitleModifier(title: embedsOwnTitle ? "固定资产" : nil))
    .refreshable {
      await store.refresh()
    }
    .task(id: currentSpaceID) {
      if appModel.overviewStore.dictionaries.accounts.isEmpty {
        await appModel.overviewStore.loadDictionariesIfNeeded()
      }
      await store.loadForActiveSpace(forceRefresh: true)
    }
    .onChange(of: appModel.searchFocusTrigger) { _, _ in
      if appModel.selectedMacSection == .fixedAssets {
        isSearchFocused = true
      }
    }
    .onChange(of: appModel.modalResetGeneration) { _, _ in
      isCreateSheetPresented = false
    }
    .onChange(of: authStore.shouldObscureContent) { _, obscured in
      if obscured { isCreateSheetPresented = false }
    }
    .sheet(isPresented: $isCreateSheetPresented) {
      FixedAssetFormSheet(appModel: appModel, editingAsset: nil)
        .ledgerPrivacyProtected(authStore: authStore)
    }
  }

  private var kpiGrid: some View {
    #if os(macOS)
    let columns = Array(repeating: GridItem(.flexible(), spacing: DesignTokens.Spacing.md), count: 4)
    #else
    let columns = Array(repeating: GridItem(.flexible(), spacing: DesignTokens.Spacing.md), count: 2)
    #endif

    let netText = store.summary.netCostCents.map { MoneyFormatter.format($0, currency: baseCurrency) } ?? "成本未知"
    let dailyText = store.summary.dailyCostCents.map { "\(MoneyFormatter.format($0, currency: baseCurrency)) / 天" } ?? "成本未知"

    return LazyVGrid(columns: columns, spacing: DesignTokens.Spacing.md) {
      LedgerMetricCard(
        title: "在用资产",
        value: "\(store.summary.activeCount) 件",
        subtitle: "含全部现持在用耐用品",
        valueColor: DesignTokens.Domain.asset,
        topAccent: DesignTokens.Domain.asset
      )

      LedgerMetricCard(
        title: "总净投入",
        value: netText,
        subtitle: store.summary.unknownCount > 0 ? "另有 \(store.summary.unknownCount) 件未知成本" : "已扣减关联退款本金",
        valueColor: DesignTokens.textPrimary
      )

      LedgerMetricCard(
        title: "在用日均成本",
        value: dailyText,
        subtitle: "纯整数分核算 · 零浮点误差",
        valueColor: DesignTokens.brand
      )

      LedgerMetricCard(
        title: "30 天内保修到期",
        value: "\(store.summary.expiringCount) 件",
        subtitle: store.summary.expiringCount > 0 ? "建议核对发票与保修卡" : "暂无临期保修",
        valueColor: store.summary.expiringCount > 0 ? DesignTokens.warning : DesignTokens.textSecondary,
        topAccent: store.summary.expiringCount > 0 ? DesignTokens.warning : nil
      )
    }
  }

  private var filterControls: some View {
    VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: DesignTokens.Spacing.sm) {
          statusPill(label: "全部", status: nil)
          ForEach(FixedAssetStatus.allCases) { st in
            statusPill(label: st.label, status: st)
          }
        }
      }

      HStack(spacing: DesignTokens.Spacing.sm) {
        HStack(spacing: DesignTokens.Spacing.sm) {
          Image(systemName: "magnifyingglass")
            .foregroundStyle(DesignTokens.textTertiary)
          TextField("搜索资产名称、分类或商户…", text: Binding(
            get: { store.searchText },
            set: { store.searchText = $0 }
          ))
          .textFieldStyle(.plain)
          .focused($isSearchFocused)
        }
        .ledgerInputFieldStyle()

        Menu {
          ForEach(FixedAssetSortOption.allCases) { opt in
            Button {
              store.sortOption = opt
            } label: {
              if store.sortOption == opt {
                Label(opt.label, systemImage: "checkmark")
              } else {
                Text(opt.label)
              }
            }
          }
        } label: {
          Label("排序", systemImage: "arrow.up.arrow.down")
        }
        .buttonStyle(LedgerSecondaryButtonStyle())

        Button {
          isCreateSheetPresented = true
        } label: {
          Label("补录", systemImage: "plus")
        }
        .buttonStyle(LedgerPrimaryButtonStyle())
      }
    }
  }

  private func statusPill(label: String, status: FixedAssetStatus?) -> some View {
    let selected = store.statusFilter == status
    return Button {
      store.statusFilter = status
    } label: {
      Text(label)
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

  private func assetRowCard(_ asset: FixedAssetDTO) -> some View {
    LedgerCard(interactive: true) {
      HStack(alignment: .center, spacing: DesignTokens.Spacing.md) {
        VStack(alignment: .leading, spacing: 5) {
          HStack(spacing: DesignTokens.Spacing.sm) {
            Text(asset.name)
              .font(LedgerFont.rowTitle)
              .foregroundStyle(DesignTokens.textPrimary)
              .lineLimit(1)
            LedgerBadge(asset.status.label, tone: asset.status.isDisposed ? .neutral : .asset)
            if asset.warrantyStatus != .unknown {
              LedgerBadge(
                warrantyShortLabel(asset),
                tone: asset.warrantyStatus == .expiring ? .warning : (asset.warrantyStatus == .covered ? .success : .neutral),
                monospaced: true
              )
            }
          }

          HStack(spacing: DesignTokens.Spacing.sm) {
            Text("购入 \(asset.purchasedOn)")
              .font(LedgerFont.monoMeta)
              .foregroundStyle(DesignTokens.textSecondary)
            Text("· 已持有 \(asset.holdingDays) 天")
              .font(LedgerFont.monoMeta)
              .foregroundStyle(DesignTokens.textSecondary)
            if let cat = asset.category, !cat.isEmpty {
              Text("· \(cat)")
                .font(LedgerFont.meta)
                .foregroundStyle(DesignTokens.textTertiary)
                .lineLimit(1)
            }
          }
        }

        Spacer()

        VStack(alignment: .trailing, spacing: 3) {
          if let daily = asset.dailyCostCents {
            Text("\(MoneyFormatter.format(daily, currency: baseCurrency)) / 天")
              .font(LedgerFont.rowAmount)
              .foregroundStyle(DesignTokens.Domain.asset)
          } else {
            Text("成本未知")
              .font(LedgerFont.secondary)
              .foregroundStyle(DesignTokens.textTertiary)
          }
          if let net = asset.netCostCents {
            Text("净投入 \(MoneyFormatter.format(net, currency: baseCurrency))")
              .font(LedgerFont.monoMeta)
              .foregroundStyle(DesignTokens.textSecondary)
          }
        }

        Image(systemName: "chevron.right")
          .font(.caption.weight(.semibold))
          .foregroundStyle(DesignTokens.textTertiary)
      }
    }
  }

  private func warrantyShortLabel(_ asset: FixedAssetDTO) -> String {
    switch asset.warrantyStatus {
    case .expiring:
      if let d = asset.warrantyDaysRemainingInt { return "保修剩 \(d) 天" }
      return "保修临期"
    case .covered:
      return "在保"
    case .expired:
      return "已过保"
    case .unknown:
      return ""
    }
  }
}

public struct FixedAssetDetailView: View {
  @Bindable public var appModel: LedgerAppModel
  public let initialAsset: FixedAssetDTO

  @Environment(\.dismiss) private var dismiss

  @State private var isEditSheetPresented = false
  @State private var isDisposeSheetPresented = false

  private let boundScope: SessionScope?
  private let boundSpaceID: String?

  public init(appModel: LedgerAppModel, initialAsset: FixedAssetDTO) {
    self.appModel = appModel
    self.initialAsset = initialAsset
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID ?? initialAsset.spaceID
  }

  private var store: FixedAssetsStore { appModel.fixedAssetsStore }
  private var authStore: AuthSessionStore { appModel.authStore }
  private var baseCurrency: String { authStore.activeSession?.activeSpace?.baseCurrency ?? "CNY" }

  private var isBoundContextValid: Bool {
    guard let boundScope, let boundSpaceID else { return false }
    return authStore.isCurrentScope(boundScope)
      && authStore.activeSession?.activeSpaceID == boundSpaceID
      && initialAsset.spaceID == boundSpaceID
  }

  /// P0-4: Never fall back to `initialAsset` once scope or activeSpaceID has changed!
  private var asset: FixedAssetDTO? {
    guard isBoundContextValid else { return nil }
    return store.assets.first(where: { $0.id == initialAsset.id && $0.spaceID == boundSpaceID }) ?? initialAsset
  }

  public var body: some View {
    Group {
      if let asset {
        ScrollView {
          VStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
            heroCard(asset)
            factsCard(asset)
            actionsCard(asset)
            AttachmentSectionView(
              authStore: authStore,
              spaceID: asset.spaceID,
              targetType: .fixedAsset,
              targetID: asset.id,
              sectionTitle: "发票、小票与保修卡"
            )
          }
          .padding(DesignTokens.Spacing.lg)
          .frame(maxWidth: 860)
          .frame(maxWidth: .infinity)
        }
      } else {
        Color.clear
      }
    }
    .ledgerCanvasBackground()
    .navigationTitle("固定资产详情")
    .inlineNavigationTitleStyle()
    .onAppear {
      if !isBoundContextValid { dismiss() }
    }
    .onChange(of: authStore.activeSession?.activeSpaceID) { _, _ in
      if !isBoundContextValid {
        isEditSheetPresented = false
        isDisposeSheetPresented = false
        dismiss()
      }
    }
    .onChange(of: authStore.sessionGen) { _, _ in
      if !isBoundContextValid {
        isEditSheetPresented = false
        isDisposeSheetPresented = false
        dismiss()
      }
    }
    .onChange(of: appModel.modalResetGeneration) { _, _ in
      isEditSheetPresented = false
      isDisposeSheetPresented = false
      if !isBoundContextValid { dismiss() }
    }
    .onChange(of: authStore.shouldObscureContent) { _, obscured in
      if obscured {
        isEditSheetPresented = false
        isDisposeSheetPresented = false
      }
    }
    .sheet(isPresented: $isEditSheetPresented) {
      if let asset {
        FixedAssetFormSheet(appModel: appModel, editingAsset: asset)
          .ledgerPrivacyProtected(authStore: authStore)
      }
    }
    .sheet(isPresented: $isDisposeSheetPresented) {
      if let asset {
        AssetDisposeSheet(appModel: appModel, asset: asset)
          .ledgerPrivacyProtected(authStore: authStore)
      }
    }
  }

  private func heroCard(_ asset: FixedAssetDTO) -> some View {
    LedgerCard(topAccent: asset.status.isDisposed ? DesignTokens.borderStrong : DesignTokens.Domain.asset) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        HStack(alignment: .top) {
          VStack(alignment: .leading, spacing: 4) {
            Text(asset.name)
              .font(LedgerFont.pageTitle)
              .foregroundStyle(DesignTokens.textPrimary)
              .textSelection(.enabled)
            HStack(spacing: DesignTokens.Spacing.sm) {
              LedgerBadge(asset.status.label, tone: asset.status.isDisposed ? .neutral : .asset)
              LedgerBadge("持有 \(asset.holdingDays) 天", tone: .neutral, monospaced: true)
              if asset.warrantyStatus != .unknown {
                LedgerBadge(
                  asset.warrantyStatus.label,
                  tone: asset.warrantyStatus == .expiring ? .warning : (asset.warrantyStatus == .covered ? .success : .neutral)
                )
              }
            }
          }
          Spacer()
          VStack(alignment: .trailing, spacing: 3) {
            if let daily = asset.dailyCostCents {
              Text("\(MoneyFormatter.format(daily, currency: baseCurrency)) / 天")
                .font(LedgerFont.heroAmount)
                .foregroundStyle(DesignTokens.Domain.asset)
            } else {
              Text("成本未知")
                .font(LedgerFont.metricAmount)
                .foregroundStyle(DesignTokens.textTertiary)
            }
            if let net = asset.netCostCents {
              Text("净投入 \(MoneyFormatter.format(net, currency: baseCurrency))")
                .font(LedgerFont.monoMeta)
                .foregroundStyle(DesignTokens.textSecondary)
            }
          }
        }
      }
    }
  }

  private func factsCard(_ asset: FixedAssetDTO) -> some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        Text("资产台账明细")
          .font(LedgerFont.sectionTitle)
          .foregroundStyle(DesignTokens.textPrimary)
          .padding(.bottom, 4)

        factRow("购入日期", asset.purchasedOn, mono: true)
        factRow(
          "原购入成本",
          asset.originalCostCents.map { MoneyFormatter.format($0, currency: baseCurrency) } ?? "未知",
          mono: true
        )
        if asset.refundedCents > 0 {
          factRow("累计退款本金", "-\(MoneyFormatter.format(asset.refundedCents, currency: baseCurrency))", valueColor: DesignTokens.Domain.refund, mono: true)
        }
        if let net = asset.netCostCents {
          factRow("净投入成本", MoneyFormatter.format(net, currency: baseCurrency), mono: true)
        }
        if let warranty = asset.warrantyUntil {
          let extra = asset.warrantyDaysRemainingInt.map { $0 >= 0 ? "（剩 \($0) 天）" : "（已过 \(-$0) 天）" } ?? ""
          factRow("保修截止", "\(warranty) \(extra)", mono: true)
        }
        if let disposed = asset.disposedOn {
          factRow("处置日期", disposed, mono: true)
          if asset.disposalProceedsCents > 0 {
            factRow("处置回款", MoneyFormatter.format(asset.disposalProceedsCents, currency: baseCurrency), valueColor: DesignTokens.success, mono: true)
          }
          if let gainLoss = asset.projectedNetGainLossCents(proceedsCents: asset.disposalProceedsCents) {
            factRow(
              "处置净损益",
              MoneyFormatter.format(gainLoss, currency: baseCurrency, signed: true),
              valueColor: gainLoss >= 0 ? DesignTokens.success : DesignTokens.textPrimary,
              mono: true
            )
          }
        }
        if let cat = asset.category, !cat.isEmpty {
          factRow("资产分类", cat)
        }
        if let merchant = asset.merchantName, !merchant.isEmpty {
          factRow("来源商户", merchant)
        }
        if let notes = asset.notes, !notes.isEmpty {
          factRow("备注", notes)
        }
      }
    }
  }

  private func actionsCard(_ asset: FixedAssetDTO) -> some View {
    HStack(spacing: DesignTokens.Spacing.sm) {
      Button {
        isEditSheetPresented = true
      } label: {
        Label("编辑资产", systemImage: "pencil")
      }
      .buttonStyle(LedgerSecondaryButtonStyle())

      if !asset.status.isDisposed {
        Button(role: .destructive) {
          isDisposeSheetPresented = true
        } label: {
          Label("标记处置 / 报废", systemImage: "archivebox")
        }
        .buttonStyle(LedgerPrimaryButtonStyle(isDestructive: true))
      }
    }
  }

  private func factRow(_ label: String, _ value: String, valueColor: Color = DesignTokens.textPrimary, mono: Bool = false) -> some View {
    HStack {
      Text(label)
        .font(LedgerFont.secondary)
        .foregroundStyle(DesignTokens.textSecondary)
      Spacer()
      Text(value)
        .font(mono ? LedgerFont.body.monospacedDigit() : LedgerFont.body)
        .foregroundStyle(valueColor)
        .textSelection(.enabled)
        .multilineTextAlignment(.trailing)
    }
  }
}

public struct FixedAssetFormSheet: View {
  @Bindable public var appModel: LedgerAppModel
  public let editingAsset: FixedAssetDTO?
  @Environment(\.dismiss) private var dismiss

  @State private var nameText: String
  @State private var categoryText: String
  @State private var notesText: String
  @State private var status: FixedAssetStatus
  @State private var unknownOriginalCost: Bool
  @State private var originalCostText: String
  @State private var purchasedDate: Date
  @State private var hasWarranty: Bool
  @State private var warrantyDate: Date
  @State private var validationError: String?

  private let boundScope: SessionScope?
  private let boundSpaceID: String?
  private let spaceTimezoneID: String

  public init(appModel: LedgerAppModel, editingAsset: FixedAssetDTO?) {
    self.appModel = appModel
    self.editingAsset = editingAsset
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID
    let tz = appModel.authStore.activeSession?.activeSpace?.timezone ?? "Asia/Shanghai"
    self.spaceTimezoneID = tz
    let todayAnchor = SpaceDateHelper.defaultPickerDate(now: appModel.authStore.clock(), timezoneIdentifier: tz)

    _nameText = State(initialValue: editingAsset?.name ?? "")
    _categoryText = State(initialValue: editingAsset?.category ?? "")
    _notesText = State(initialValue: editingAsset?.notes ?? "")
    _status = State(initialValue: editingAsset?.status ?? .active)
    _unknownOriginalCost = State(initialValue: editingAsset != nil ? (editingAsset?.originalCostCents == nil) : false)
    _originalCostText = State(initialValue: editingAsset?.originalCostCents.map { MoneyFormatter.centsToDecimalInput($0) } ?? "")
    _purchasedDate = State(initialValue: editingAsset.flatMap { SpaceDateHelper.date(fromCalendarDate: $0.purchasedOn, timezoneIdentifier: tz) } ?? todayAnchor)
    _hasWarranty = State(initialValue: editingAsset?.warrantyUntil != nil)
    _warrantyDate = State(initialValue: editingAsset?.warrantyUntil.flatMap { SpaceDateHelper.date(fromCalendarDate: $0, timezoneIdentifier: tz) } ?? todayAnchor)
  }

  public var body: some View {
    let cal = SpaceDateHelper.calendar(for: spaceTimezoneID)
    let tz = SpaceDateHelper.timeZone(for: spaceTimezoneID)
    let baseCurrency = appModel.authStore.activeSession?.activeSpace?.baseCurrency ?? "CNY"

    NavigationStack {
      Form {
        if let validationError {
          Text(validationError).foregroundStyle(DesignTokens.danger)
        }
        Section("基本信息") {
          TextField("资产名称（必填）", text: $nameText)
          TextField("分类标签（如：数码设备、家电）", text: $categoryText)
          if editingAsset?.status.isDisposed != true {
            Picker("持有状态", selection: $status) {
              Text("在用").tag(FixedAssetStatus.active)
              Text("闲置").tag(FixedAssetStatus.idle)
            }
          }
          TextField("备注（可选）", text: $notesText)
        }

        if editingAsset == nil {
          Section("购入与成本（\(baseCurrency)）") {
            DatePicker("购入日期", selection: $purchasedDate, displayedComponents: .date)
            Toggle("原购入成本未知", isOn: $unknownOriginalCost)
            if !unknownOriginalCost {
              TextField("原购入成本（元）", text: $originalCostText)
                .ledgerNumericKeyboard()
            }
          }
        }

        Section("保修期限") {
          Toggle("记录保修截止日期", isOn: $hasWarranty)
          if hasWarranty {
            DatePicker("保修截止", selection: $warrantyDate, displayedComponents: .date)
          }
        }
      }
      .environment(\.calendar, cal)
      .environment(\.timeZone, tz)
      .navigationTitle(editingAsset == nil ? "补录固定资产" : "编辑固定资产")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: PlatformToolbarRole.confirmation.placement) {
          Button("保存") {
            Task { await submit() }
          }
          .fontWeight(.semibold)
          .disabled(appModel.fixedAssetsStore.isSubmitting)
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

  private func submit() async {
    guard let boundScope, let boundSpaceID,
          appModel.authStore.isCurrentScope(boundScope),
          appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
    else {
      dismiss()
      return
    }
    validationError = nil
    let cleanName = nameText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanName.isEmpty else {
      validationError = "请输入固定资产名称。"
      return
    }
    let cleanCat = categoryText.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanNotes = notesText.trimmingCharacters(in: .whitespacesAndNewlines)
    let warrantyYMD = hasWarranty ? SpaceDateHelper.calendarDate(from: warrantyDate, timezoneIdentifier: spaceTimezoneID) : nil

    if let editingAsset {
      let req = UpdateFixedAssetRequest(
        fixedAssetID: editingAsset.id,
        name: cleanName,
        category: cleanCat.isEmpty ? nil : cleanCat,
        notes: cleanNotes.isEmpty ? nil : cleanNotes,
        warrantyUntil: warrantyYMD,
        status: editingAsset.status.isDisposed ? nil : status
      )
      if await appModel.fixedAssetsStore.updateAsset(req, boundScope: boundScope, boundSpaceID: boundSpaceID) != nil {
        appModel.showToast("固定资产已更新。", forScope: boundScope, spaceID: boundSpaceID)
        dismiss()
      } else {
        validationError = appModel.fixedAssetsStore.errorMessage
      }
    } else {
      let costCents: Int64?
      if unknownOriginalCost {
        costCents = nil
      } else {
        do {
          costCents = try MoneyFormatter.parseMajorToCents(originalCostText, allowNegative: false, allowZero: true)
        } catch {
          validationError = error.localizedDescription
          return
        }
      }
      let purchasedYMD = SpaceDateHelper.calendarDate(from: purchasedDate, timezoneIdentifier: spaceTimezoneID)
      let req = CreateFixedAssetRequest(
        name: cleanName,
        category: cleanCat.isEmpty ? nil : cleanCat,
        notes: cleanNotes.isEmpty ? nil : cleanNotes,
        warrantyUntil: warrantyYMD,
        status: status,
        originalCostCents: costCents,
        purchasedOn: purchasedYMD
      )
      if await appModel.fixedAssetsStore.createAsset(req, boundScope: boundScope, boundSpaceID: boundSpaceID) != nil {
        appModel.showToast("已补录固定资产「\(cleanName)」。", forScope: boundScope, spaceID: boundSpaceID)
        dismiss()
      } else {
        validationError = appModel.fixedAssetsStore.errorMessage
      }
    }
  }
}

/// Asset disposal / scrap sheet with mandatory three-element irreversible secondary confirmation dialog:
/// (1) Asset name, (2) Disposal date + residual/proceeds & net gain/loss impact, (3) Irreversible status freeze warning.
public struct AssetDisposeSheet: View {
  @Bindable public var appModel: LedgerAppModel
  public let asset: FixedAssetDTO
  @Environment(\.dismiss) private var dismiss

  @State private var disposalStatus: FixedAssetDisposalStatus = .sold
  @State private var disposedDate: Date
  @State private var proceedsText: String = ""
  @State private var recordIncome: Bool = true
  @State private var destinationAccountID: String = ""
  @State private var validationError: String?
  @State private var pendingDisposePayload: DisposeFixedAssetRequest?
  @State private var pendingConfirmSummary: String = ""

  private let boundScope: SessionScope?
  private let boundSpaceID: String?
  private let spaceTimezoneID: String

  public init(appModel: LedgerAppModel, asset: FixedAssetDTO) {
    self.appModel = appModel
    self.asset = asset
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID
    let tz = appModel.authStore.activeSession?.activeSpace?.timezone ?? "Asia/Shanghai"
    self.spaceTimezoneID = tz
    _disposedDate = State(initialValue: SpaceDateHelper.defaultPickerDate(now: appModel.authStore.clock(), timezoneIdentifier: tz))
  }

  private var baseCurrency: String { appModel.authStore.activeSession?.activeSpace?.baseCurrency ?? "CNY" }
  private var baseFundingAccounts: [AccountDTO] {
    appModel.overviewStore.dictionaries.fundingAccounts.filter { $0.currency == baseCurrency }
  }

  public var body: some View {
    let cal = SpaceDateHelper.calendar(for: spaceTimezoneID)
    let tz = SpaceDateHelper.timeZone(for: spaceTimezoneID)

    NavigationStack {
      Form {
        if let validationError {
          Text(validationError).foregroundStyle(DesignTokens.danger)
        }

        Section("待处置资产") {
          LabeledContent("资产名称", value: asset.name)
          LabeledContent("购入日期", value: asset.purchasedOn).monospacedDigit()
          if let net = asset.netCostCents {
            LabeledContent("当前净投入", value: MoneyFormatter.format(net, currency: baseCurrency)).monospacedDigit()
          }
        }

        Section("处置信息") {
          Picker("处置方式", selection: $disposalStatus) {
            ForEach(FixedAssetDisposalStatus.allCases) { mode in
              Text(mode.label).tag(mode)
            }
          }
          DatePicker("处置日期", selection: $disposedDate, displayedComponents: .date)

          if disposalStatus == .sold {
            TextField("售出回款 / 残值（\(baseCurrency) 元）", text: $proceedsText)
              .ledgerNumericKeyboard()
            Toggle("同时记一笔「闲置变现」收入", isOn: $recordIncome)
            if recordIncome {
              Picker("入账账户（\(baseCurrency)）", selection: $destinationAccountID) {
                Text("请选择本位币账户").tag("")
                ForEach(baseFundingAccounts) { acct in
                  Text(acct.name).tag(acct.id)
                }
              }
            }
          }
        }

        Section {
          Text("标记处置后，该资产的持有天数与日均成本将永久定格且无法撤销。")
            .font(LedgerFont.meta)
            .foregroundStyle(DesignTokens.danger)
        }
      }
      .environment(\.calendar, cal)
      .environment(\.timeZone, tz)
      .navigationTitle("标记资产处置")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: PlatformToolbarRole.confirmation.placement) {
          Button("下一步确认") {
            prepareConfirmation()
          }
          .fontWeight(.semibold)
          .foregroundStyle(DesignTokens.danger)
          .disabled(appModel.fixedAssetsStore.isSubmitting)
        }
      }
      .onAppear {
        if destinationAccountID.isEmpty {
          destinationAccountID = baseFundingAccounts.first?.id ?? ""
        }
      }
      .onChange(of: appModel.modalResetGeneration) { _, _ in
        pendingDisposePayload = nil
        dismiss()
      }
      .confirmationDialog(
        "确认永久标记处置「\(asset.name)」？",
        isPresented: Binding(
          get: { pendingDisposePayload != nil },
          set: { if !$0 { pendingDisposePayload = nil } }
        ),
        titleVisibility: .visible
      ) {
        if let payload = pendingDisposePayload {
          Button("确认永久标记为「\(payload.status.label)」", role: .destructive) {
            Task { await executeDispose(payload) }
          }
        }
        Button("返回修改", role: .cancel) {
          pendingDisposePayload = nil
        }
      } message: {
        Text(pendingConfirmSummary)
      }
    }
    #if os(macOS)
    .frame(minWidth: 460, minHeight: 420)
    #else
    .presentationDetents([.large])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }

  private func prepareConfirmation() {
    validationError = nil
    let disposedYMD = SpaceDateHelper.calendarDate(from: disposedDate, timezoneIdentifier: spaceTimezoneID)
    guard disposedYMD >= asset.purchasedOn else {
      validationError = "处置日期（\(disposedYMD)）不能早于购入日期（\(asset.purchasedOn)）。"
      return
    }

    var proceedsCents: Int64 = 0
    if disposalStatus == .sold {
      let trimmed = proceedsText.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty {
        do {
          proceedsCents = try MoneyFormatter.parseMajorToCents(trimmed, allowNegative: false, allowZero: true)
        } catch {
          validationError = error.localizedDescription
          return
        }
      }
      if recordIncome {
        guard proceedsCents > 0 else {
          validationError = "勾选「同时记一笔闲置变现收入」时，售出回款金额必须大于 0。"
          return
        }
        guard !destinationAccountID.isEmpty else {
          validationError = "请选择一个本位币（\(baseCurrency)）入账账户。"
          return
        }
      }
    }

    let gainLossText: String = {
      if let diff = asset.projectedNetGainLossCents(proceedsCents: proceedsCents) {
        return "净损益影响 \(MoneyFormatter.format(diff, currency: baseCurrency, signed: true))"
      }
      return "原成本未知（净损益不适用）"
    }()
    let proceedsSummary = disposalStatus == .sold
      ? "残值/回款 \(MoneyFormatter.format(proceedsCents, currency: baseCurrency))（\(gainLossText)）"
      : "残值 \(MoneyFormatter.format(0, currency: baseCurrency))（\(gainLossText)）"

    // Three mandatory confirmation elements: asset name + disposal date & residual/gain-loss impact + irreversibility.
    pendingConfirmSummary = "资产「\(asset.name)」将于 \(disposedYMD) 标记为「\(disposalStatus.label)」，\(proceedsSummary)。此状态一经确认即永久定格且不可撤销（原账目与发票附件保留完好）。"
    pendingDisposePayload = DisposeFixedAssetRequest(
      fixedAssetID: asset.id,
      status: disposalStatus,
      disposedOn: disposedYMD,
      disposalProceedsCents: disposalStatus == .sold ? proceedsCents : nil,
      recordIncome: disposalStatus == .sold && recordIncome,
      destinationAccountID: disposalStatus == .sold && recordIncome ? destinationAccountID : nil
    )
  }

  private func executeDispose(_ payload: DisposeFixedAssetRequest) async {
    guard let boundScope, let boundSpaceID,
          appModel.authStore.isCurrentScope(boundScope),
          appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
    else {
      pendingDisposePayload = nil
      dismiss()
      return
    }
    if await appModel.fixedAssetsStore.disposeAsset(payload, boundScope: boundScope, boundSpaceID: boundSpaceID) != nil {
      appModel.showToast("固定资产「\(asset.name)」已标记为\(payload.status.label)。", forScope: boundScope, spaceID: boundSpaceID)
      pendingDisposePayload = nil
      dismiss()
    } else {
      pendingDisposePayload = nil
      validationError = appModel.fixedAssetsStore.errorMessage
    }
  }
}

private struct OptionalNavigationTitleModifier: ViewModifier {
  let title: String?
  func body(content: Content) -> some View {
    if let title {
      content.navigationTitle(title).inlineNavigationTitleStyle()
    } else {
      content
    }
  }
}
