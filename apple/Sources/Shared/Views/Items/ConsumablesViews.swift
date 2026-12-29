import SwiftUI

public struct ConsumablesListView: View {
  @Bindable public var appModel: LedgerAppModel
  public let embedsOwnTitle: Bool

  @State private var isCreateSheetPresented = false
  @State private var restockingConsumable: ConsumableDTO?
  @State private var calibratingConsumable: ConsumableDTO?
  @State private var claimingPurchase: UnclaimedConsumablePurchaseDTO?
  @FocusState private var isSearchFocused: Bool

  public init(appModel: LedgerAppModel, embedsOwnTitle: Bool = true) {
    self.appModel = appModel
    self.embedsOwnTitle = embedsOwnTitle
  }

  private var store: ConsumablesStore { appModel.consumablesStore }
  private var authStore: AuthSessionStore { appModel.authStore }
  private var currentSpaceID: String { authStore.activeSession?.activeSpace?.id ?? "" }

  public var body: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
        if let err = store.errorMessage {
          LedgerBanner(tone: .danger, icon: "exclamationmark.triangle.fill", title: "消耗品操作提示", detail: err, actionTitle: "重试") {
            Task { await store.refresh() }
          }
        }

        kpiGrid

        if !store.unclaimed.isEmpty {
          unclaimedBannerCard
        }

        filterControls

        if store.isLoading && store.consumables.isEmpty {
          VStack(spacing: DesignTokens.Spacing.md) {
            LedgerSkeletonBlock(height: 112)
            LedgerSkeletonBlock(height: 112)
          }
        } else if store.filteredConsumables.isEmpty {
          LedgerCard {
            ContentUnavailableView {
              Label(store.consumables.isEmpty ? "暂无日用消耗品" : "无匹配消耗品", systemImage: "shippingbox")
            } description: {
              Text(store.consumables.isEmpty ? "新建高频日用品目，一键记录开封、用完与补货，自动推算预计用完日。" : "可切换筛选胶囊或清空搜索词。")
            } actions: {
              Button("+ 新建消耗品") {
                isCreateSheetPresented = true
              }
              .buttonStyle(LedgerPrimaryButtonStyle())
            }
            .padding(.vertical, DesignTokens.Spacing.lg)
          }
        } else {
          VStack(spacing: DesignTokens.Spacing.md) {
            ForEach(store.filteredConsumables) { item in
              consumableCard(item)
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
    .modifier(ConsumableOptionalTitleModifier(title: embedsOwnTitle ? "日用消耗品" : nil))
    .refreshable {
      await store.refresh()
    }
    .task(id: currentSpaceID) {
      await store.loadForActiveSpace(forceRefresh: true)
    }
    .onChange(of: appModel.searchFocusTrigger) { _, _ in
      if appModel.selectedMacSection == .consumables {
        isSearchFocused = true
      }
    }
    .onChange(of: appModel.modalResetGeneration) { _, _ in
      dismissAllSheets()
    }
    .onChange(of: authStore.shouldObscureContent) { _, obscured in
      if obscured { dismissAllSheets() }
    }
    .sheet(isPresented: $isCreateSheetPresented) {
      ConsumableCreateSheet(appModel: appModel)
        .ledgerPrivacyProtected(authStore: authStore)
    }
    .sheet(item: $restockingConsumable) { item in
      ConsumableRestockSheet(appModel: appModel, consumable: item)
        .ledgerPrivacyProtected(authStore: authStore)
    }
    .sheet(item: $calibratingConsumable) { item in
      ConsumableCalibrateSheet(appModel: appModel, consumable: item)
        .ledgerPrivacyProtected(authStore: authStore)
    }
    .sheet(item: $claimingPurchase) { purchase in
      ConsumableClaimSheet(appModel: appModel, purchase: purchase)
        .ledgerPrivacyProtected(authStore: authStore)
    }
  }

  private func dismissAllSheets() {
    isCreateSheetPresented = false
    restockingConsumable = nil
    calibratingConsumable = nil
    claimingPurchase = nil
  }

  private var kpiGrid: some View {
    #if os(macOS)
    let columns = Array(repeating: GridItem(.flexible(), spacing: DesignTokens.Spacing.md), count: 4)
    #else
    let columns = Array(repeating: GridItem(.flexible(), spacing: DesignTokens.Spacing.md), count: 2)
    #endif

    return LazyVGrid(columns: columns, spacing: DesignTokens.Spacing.md) {
      LedgerMetricCard(
        title: "在用件数",
        value: "\(store.summary.inUse) 件",
        subtitle: "当前已开封正在消耗",
        valueColor: DesignTokens.brand,
        topAccent: DesignTokens.brand
      )

      LedgerMetricCard(
        title: "7 天内预计用完",
        value: "\(store.summary.dueSoon) 件",
        subtitle: store.summary.dueSoon > 0 ? "含已超期品目" : "周期充裕",
        valueColor: store.summary.dueSoon > 0 ? DesignTokens.warning : DesignTokens.textSecondary,
        topAccent: store.summary.dueSoon > 0 ? DesignTokens.warning : nil
      )

      LedgerMetricCard(
        title: "低库存待补货",
        value: "\(store.summary.lowStock) 件",
        subtitle: "未开封库存 ≤ 阈值",
        valueColor: store.summary.lowStock > 0 ? DesignTokens.warning : DesignTokens.textSecondary
      )

      LedgerMetricCard(
        title: "待认领采购",
        value: "\(store.summary.unclaimed) 笔",
        subtitle: store.summary.unclaimed > 0 ? "点下方卡片快捷入库" : "已全部认领入库",
        valueColor: store.summary.unclaimed > 0 ? DesignTokens.brand : DesignTokens.textSecondary
      )
    }
  }

  private var unclaimedBannerCard: some View {
    LedgerCard(topAccent: DesignTokens.brand) {
      DisclosureGroup("待认领的消耗品采购（\(store.unclaimed.count) 笔）") {
        VStack(spacing: DesignTokens.Spacing.sm) {
          ForEach(store.unclaimed) { item in
            HStack {
              VStack(alignment: .leading, spacing: 2) {
                Text(item.title)
                  .font(LedgerFont.rowTitle)
                  .foregroundStyle(DesignTokens.textPrimary)
                Text("\(item.paidOn) · \(item.merchantName) · 数量 \(item.quantity)")
                  .font(LedgerFont.monoMeta)
                  .foregroundStyle(DesignTokens.textSecondary)
              }
              Spacer()
              Button("认领入库") {
                claimingPurchase = item
              }
              .buttonStyle(LedgerSecondaryButtonStyle())
            }
            .padding(DesignTokens.Spacing.sm)
            .background(DesignTokens.bgSubtle, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous))
          }
        }
        .padding(.top, DesignTokens.Spacing.sm)
      }
      .font(LedgerFont.sectionTitle)
      .foregroundStyle(DesignTokens.textPrimary)
    }
  }

  private var filterControls: some View {
    VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: DesignTokens.Spacing.sm) {
          ForEach(ConsumableStatusFilter.allCases) { f in
            let selected = store.statusFilter == f
            Button {
              store.statusFilter = f
            } label: {
              Text(f.label)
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

      HStack(spacing: DesignTokens.Spacing.sm) {
        HStack(spacing: DesignTokens.Spacing.sm) {
          Image(systemName: "magnifyingglass")
            .foregroundStyle(DesignTokens.textTertiary)
          TextField("搜索消耗品名称、分类…", text: Binding(
            get: { store.searchText },
            set: { store.searchText = $0 }
          ))
          .textFieldStyle(.plain)
          .focused($isSearchFocused)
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

  private func consumableCard(_ item: ConsumableDTO) -> some View {
    LedgerCard(topAccent: cardAccent(for: item), interactive: true) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        NavigationLink {
          ConsumableDetailView(appModel: appModel, initialConsumable: item)
        } label: {
          VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
            HStack(alignment: .center) {
              HStack(spacing: DesignTokens.Spacing.sm) {
                Text(item.name)
                  .font(LedgerFont.rowTitle)
                  .foregroundStyle(DesignTokens.textPrimary)
                if let unit = item.unitLabel, !unit.isEmpty {
                  Text(unit)
                    .font(LedgerFont.meta)
                    .foregroundStyle(DesignTokens.textTertiary)
                }
              }
              Spacer()
              HStack(spacing: 6) {
                if item.urgency == .overdue {
                  LedgerBadge("已超期", tone: .danger)
                } else if item.urgency == .dueSoon {
                  LedgerBadge("临期", tone: .warning)
                }
                LedgerBadge(
                  "未开封 \(item.unopenedStock)",
                  tone: item.lowStock ? .warning : .neutral,
                  monospaced: true
                )
              }
            }

            if let progress = item.cycleProgressFraction {
              ProgressView(value: progress)
                .tint(item.urgency == .overdue ? DesignTokens.danger : (item.urgency == .dueSoon ? DesignTokens.warning : DesignTokens.brand))
            }

            HStack(spacing: DesignTokens.Spacing.md) {
              factColumn("开封日", item.openedOn ?? "暂无在用")
              factColumn("平均周期", item.averageDaysInt.map { "\($0) 天" } ?? "—")
              factColumn(
                "预计用完",
                expectedFinishText(item),
                color: item.urgency == .overdue ? DesignTokens.danger : (item.urgency == .dueSoon ? DesignTokens.warning : DesignTokens.textPrimary)
              )
            }
          }
        }
        .buttonStyle(.plain)

        if item.needsCalibration {
          LedgerBanner(
            tone: .warning,
            icon: "exclamationmark.triangle",
            title: "退货库存不足，请校准库存",
            actionTitle: "立即校准"
          ) {
            calibratingConsumable = item
          }
        }

        HStack(spacing: DesignTokens.Spacing.sm) {
          if item.isActive {
            if item.isInUse {
              Button("已用完") {
                guard let scope = authStore.currentScope,
                      let spaceID = authStore.activeSession?.activeSpaceID
                else { return }
                Task {
                  if await store.finishUnit(consumableID: item.id, boundScope: scope, boundSpaceID: spaceID) {
                    appModel.showToast("已记录「\(item.name)」用完，周期已更新。", forScope: scope, spaceID: spaceID)
                  }
                }
              }
              .buttonStyle(LedgerPrimaryButtonStyle())
              .disabled(store.isSubmitting)
            } else if item.unopenedStock > 0 {
              Button("开封一件") {
                guard let scope = authStore.currentScope,
                      let spaceID = authStore.activeSession?.activeSpaceID
                else { return }
                Task {
                  if await store.openUnit(consumableID: item.id, boundScope: scope, boundSpaceID: spaceID) {
                    appModel.showToast("已开封「\(item.name)」1 件。", forScope: scope, spaceID: spaceID)
                  }
                }
              }
              .buttonStyle(LedgerPrimaryButtonStyle())
              .disabled(store.isSubmitting)
            } else {
              Button("库存为 0 · 快捷补录") {
                restockingConsumable = item
              }
              .buttonStyle(LedgerPrimaryButtonStyle())
            }

            Button("+ 补货") {
              restockingConsumable = item
            }
            .buttonStyle(LedgerSecondaryButtonStyle())
          } else {
            Button("恢复启用") {
              guard let scope = authStore.currentScope,
                    let spaceID = authStore.activeSession?.activeSpaceID
              else { return }
              Task {
                if await store.restore(consumableID: item.id, boundScope: scope, boundSpaceID: spaceID) {
                  appModel.showToast("已恢复启用「\(item.name)」。", forScope: scope, spaceID: spaceID)
                }
              }
            }
            .buttonStyle(LedgerSecondaryButtonStyle())
          }
        }
      }
    }
  }

  private func cardAccent(for item: ConsumableDTO) -> Color? {
    if item.urgency == .overdue { return DesignTokens.danger }
    if item.urgency == .dueSoon || item.lowStock { return DesignTokens.warning }
    return nil
  }

  private func factColumn(_ label: String, _ value: String, color: Color = DesignTokens.textPrimary) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(label)
        .font(LedgerFont.meta)
        .foregroundStyle(DesignTokens.textTertiary)
      Text(value)
        .font(LedgerFont.monoMeta.weight(.medium))
        .foregroundStyle(color)
        .lineLimit(1)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func expectedFinishText(_ item: ConsumableDTO) -> String {
    guard let end = item.expectedFinishOn else { return "—" }
    let shortEnd = end.count >= 10 ? String(end.dropFirst(5)) : end
    if let rem = item.remainingDaysInt {
      return rem < 0 ? "\(shortEnd) · 超 \(-rem) 天" : "\(shortEnd) · 剩 \(rem) 天"
    }
    return shortEnd
  }
}

public struct ConsumableDetailView: View {
  @Bindable public var appModel: LedgerAppModel
  public let initialConsumable: ConsumableDTO

  @Environment(\.dismiss) private var dismiss

  @State private var isRestockPresented = false
  @State private var isCalibratePresented = false
  @State private var showArchiveConfirm = false

  private let boundScope: SessionScope?
  private let boundSpaceID: String?

  public init(appModel: LedgerAppModel, initialConsumable: ConsumableDTO) {
    self.appModel = appModel
    self.initialConsumable = initialConsumable
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID ?? initialConsumable.spaceID
  }

  private var store: ConsumablesStore { appModel.consumablesStore }
  private var authStore: AuthSessionStore { appModel.authStore }

  private var isBoundContextValid: Bool {
    guard let boundScope, let boundSpaceID else { return false }
    return authStore.isCurrentScope(boundScope)
      && authStore.activeSession?.activeSpaceID == boundSpaceID
      && initialConsumable.spaceID == boundSpaceID
  }

  /// P0-4: Never fall back to `initialConsumable` when scope or activeSpaceID has changed!
  private var item: ConsumableDTO? {
    guard isBoundContextValid else { return nil }
    if let detail = store.selectedDetail,
       detail.consumable.id == initialConsumable.id,
       detail.consumable.spaceID == boundSpaceID {
      return detail.consumable
    }
    return store.consumables.first(where: { $0.id == initialConsumable.id && $0.spaceID == boundSpaceID })
      ?? initialConsumable
  }

  private var logs: [ConsumableLogDTO] {
    guard isBoundContextValid else { return [] }
    if let detail = store.selectedDetail,
       detail.consumable.id == initialConsumable.id,
       detail.consumable.spaceID == boundSpaceID {
      return detail.logs
    }
    return []
  }

  public var body: some View {
    Group {
      if let item {
        ScrollView {
          VStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
            headerCard(item)
            actionBar(item)
            logsCard
          }
          .padding(DesignTokens.Spacing.lg)
          .frame(maxWidth: 840)
          .frame(maxWidth: .infinity)
        }
      } else {
        Color.clear
      }
    }
    .ledgerCanvasBackground()
    .navigationTitle(item?.name ?? "消耗品详情")
    .inlineNavigationTitleStyle()
    .onAppear {
      if !isBoundContextValid { dismiss() }
    }
    .task(id: initialConsumable.id) {
      guard isBoundContextValid else {
        dismiss()
        return
      }
      await store.loadDetail(consumableID: initialConsumable.id)
    }
    .onChange(of: authStore.activeSession?.activeSpaceID) { _, _ in
      if !isBoundContextValid {
        isRestockPresented = false
        isCalibratePresented = false
        showArchiveConfirm = false
        dismiss()
      }
    }
    .onChange(of: authStore.sessionGen) { _, _ in
      if !isBoundContextValid {
        isRestockPresented = false
        isCalibratePresented = false
        showArchiveConfirm = false
        dismiss()
      }
    }
    .onChange(of: appModel.modalResetGeneration) { _, _ in
      isRestockPresented = false
      isCalibratePresented = false
      showArchiveConfirm = false
      if !isBoundContextValid { dismiss() }
    }
    .onChange(of: authStore.shouldObscureContent) { _, obscured in
      if obscured {
        isRestockPresented = false
        isCalibratePresented = false
        showArchiveConfirm = false
      }
    }
    .sheet(isPresented: $isRestockPresented) {
      if let item {
        ConsumableRestockSheet(appModel: appModel, consumable: item)
          .ledgerPrivacyProtected(authStore: authStore)
      }
    }
    .sheet(isPresented: $isCalibratePresented) {
      if let item {
        ConsumableCalibrateSheet(appModel: appModel, consumable: item)
          .ledgerPrivacyProtected(authStore: authStore)
      }
    }
    .confirmationDialog("停用归档「\(item?.name ?? "")」？", isPresented: $showArchiveConfirm, titleVisibility: .visible) {
      if let item, let boundScope, let boundSpaceID {
        Button("确认归档", role: .destructive) {
          Task {
            if await store.archive(consumableID: item.id, boundScope: boundScope, boundSpaceID: boundSpaceID) {
              appModel.showToast("已归档消耗品「\(item.name)」。", forScope: boundScope, spaceID: boundSpaceID)
            }
          }
        }
      }
      Button("取消", role: .cancel) {}
    } message: {
      if let item {
        Text("归档后「\(item.name)」不再计入低库存提醒，但全部历史日志保留完好且随时可恢复启用。")
      }
    }
  }

  private func headerCard(_ item: ConsumableDTO) -> some View {
    LedgerCard(topAccent: item.urgency == .overdue ? DesignTokens.danger : DesignTokens.brand) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        HStack {
          Text(item.name)
            .font(LedgerFont.pageTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          LedgerBadge("未开封 \(item.unopenedStock)", tone: item.lowStock ? .warning : .brand, monospaced: true)
        }
        if let cat = item.category, !cat.isEmpty {
          Text("分类：\(cat)")
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textSecondary)
        }
        Text("低库存提醒阈值：\(item.lowStockThreshold) · 平均周期：\(item.averageDaysInt.map { "\($0) 天" } ?? "暂无样本")")
          .font(LedgerFont.monoMeta)
          .foregroundStyle(DesignTokens.textSecondary)
        if let notes = item.notes, !notes.isEmpty {
          Text(notes)
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textTertiary)
        }
      }
    }
  }

  private func actionBar(_ item: ConsumableDTO) -> some View {
    HStack(spacing: DesignTokens.Spacing.sm) {
      if item.isActive {
        Button("+ 补货") { isRestockPresented = true }
          .buttonStyle(LedgerPrimaryButtonStyle())
        Button("校准库存") { isCalibratePresented = true }
          .buttonStyle(LedgerSecondaryButtonStyle())
        Button("停用归档", role: .destructive) { showArchiveConfirm = true }
          .buttonStyle(LedgerSecondaryButtonStyle())
      } else {
        Button("恢复启用") {
          guard let boundScope, let boundSpaceID else { return }
          Task {
            if await store.restore(consumableID: item.id, boundScope: boundScope, boundSpaceID: boundSpaceID) {
              appModel.showToast("已恢复启用「\(item.name)」。", forScope: boundScope, spaceID: boundSpaceID)
            }
          }
        }
        .buttonStyle(LedgerPrimaryButtonStyle())
      }
    }
  }

  private var logsCard: some View {
    LedgerCard(padding: 0) {
      VStack(alignment: .leading, spacing: 0) {
        HStack {
          Text("生命周期操作日志")
            .font(LedgerFont.sectionTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          if store.isLoadingDetail {
            ProgressView().controlSize(.small)
          }
        }
        .padding(DesignTokens.Spacing.md)

        Divider().overlay(DesignTokens.borderSubtle)

        if logs.isEmpty {
          Text("暂无记录。")
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textTertiary)
            .frame(maxWidth: .infinity)
            .padding(.vertical, DesignTokens.Spacing.xl)
        } else {
          ForEach(Array(logs.enumerated()), id: \.element.id) { index, log in
            HStack {
              VStack(alignment: .leading, spacing: 2) {
                Text(log.eventLabel)
                  .font(LedgerFont.rowTitle)
                  .foregroundStyle(DesignTokens.textPrimary)
                Text(log.occurredOn)
                  .font(LedgerFont.monoMeta)
                  .foregroundStyle(DesignTokens.textSecondary)
              }
              Spacer()
              if log.stockDelta != 0 {
                Text(log.stockDelta > 0 ? "+\(log.stockDelta)" : "\(log.stockDelta)")
                  .font(LedgerFont.rowAmount)
                  .foregroundStyle(log.stockDelta > 0 ? DesignTokens.success : DesignTokens.textPrimary)
              }
            }
            .padding(.horizontal, DesignTokens.Spacing.md)
            .padding(.vertical, 10)

            if index < logs.count - 1 {
              Divider().overlay(DesignTokens.borderSubtle).padding(.leading, DesignTokens.Spacing.md)
            }
          }
        }
      }
    }
  }
}

public struct ConsumableCreateSheet: View {
  @Bindable public var appModel: LedgerAppModel
  @Environment(\.dismiss) private var dismiss

  @State private var nameText = ""
  @State private var unitLabel = ""
  @State private var categoryText = ""
  @State private var notesText = ""
  @State private var unopenedStock = 1
  @State private var lowStockThreshold = 1
  @State private var validationError: String?

  private let boundScope: SessionScope?
  private let boundSpaceID: String?

  public init(appModel: LedgerAppModel) {
    self.appModel = appModel
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID
  }

  public var body: some View {
    NavigationStack {
      Form {
        if let validationError {
          Text(validationError).foregroundStyle(DesignTokens.danger)
        }
        Section("消耗品信息") {
          TextField("品名（例如：洗碗机凝珠、滤芯）", text: $nameText)
          TextField("单位（可选，例如：盒 / 瓶 / 支）", text: $unitLabel)
          TextField("分类（可选，例如：家居清洁）", text: $categoryText)
          Stepper("初始未开封库存：\(unopenedStock)", value: $unopenedStock, in: 0...999)
            .monospacedDigit()
          Stepper("低库存提醒阈值：\(lowStockThreshold)", value: $lowStockThreshold, in: 0...99)
            .monospacedDigit()
          TextField("备注（可选）", text: $notesText)
        }
      }
      .navigationTitle("新建日用消耗品")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: PlatformToolbarRole.confirmation.placement) {
          Button("创建") {
            guard let boundScope, let boundSpaceID,
                  appModel.authStore.isCurrentScope(boundScope),
                  appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
            else {
              dismiss()
              return
            }
            let name = nameText.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty else {
              validationError = "请输入消耗品名称。"
              return
            }
            let unit = unitLabel.trimmingCharacters(in: .whitespacesAndNewlines)
            let cat = categoryText.trimmingCharacters(in: .whitespacesAndNewlines)
            let notes = notesText.trimmingCharacters(in: .whitespacesAndNewlines)
            Task {
              if await appModel.consumablesStore.createConsumable(
                name: name,
                unitLabel: unit.isEmpty ? nil : unit,
                category: cat.isEmpty ? nil : cat,
                notes: notes.isEmpty ? nil : notes,
                lowStockThreshold: lowStockThreshold,
                unopenedStock: unopenedStock,
                boundScope: boundScope,
                boundSpaceID: boundSpaceID
              ) {
                appModel.showToast("已创建消耗品「\(name)」。", forScope: boundScope, spaceID: boundSpaceID)
                dismiss()
              } else {
                validationError = appModel.consumablesStore.errorMessage
              }
            }
          }
          .fontWeight(.semibold)
          .disabled(appModel.consumablesStore.isSubmitting)
        }
      }
      .onChange(of: appModel.modalResetGeneration) { _, _ in dismiss() }
    }
    #if os(macOS)
    .frame(minWidth: 440, minHeight: 380)
    #else
    .presentationDetents([.medium, .large])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }
}

public struct ConsumableRestockSheet: View {
  @Bindable public var appModel: LedgerAppModel
  public let consumable: ConsumableDTO
  @Environment(\.dismiss) private var dismiss

  @State private var quantity: Int = 1
  @State private var errorMessage: String?

  private let boundScope: SessionScope?
  private let boundSpaceID: String?

  public init(appModel: LedgerAppModel, consumable: ConsumableDTO) {
    self.appModel = appModel
    self.consumable = consumable
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID
  }

  public var body: some View {
    NavigationStack {
      Form {
        if let errorMessage {
          Text(errorMessage).foregroundStyle(DesignTokens.danger)
        }
        Section("补录未开封库存（稳定幂等键防重）") {
          LabeledContent("消耗品", value: consumable.name)
          LabeledContent("当前未开封", value: "\(consumable.unopenedStock)").monospacedDigit()
          Stepper("本次补货数量：+\(quantity)", value: $quantity, in: 1...999)
            .monospacedDigit()
        }
      }
      .navigationTitle("补货入库")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: PlatformToolbarRole.confirmation.placement) {
          Button("确认补货") {
            guard let boundScope, let boundSpaceID,
                  appModel.authStore.isCurrentScope(boundScope),
                  appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
            else {
              dismiss()
              return
            }
            Task {
              if await appModel.consumablesStore.restock(
                consumableID: consumable.id,
                quantity: quantity,
                boundScope: boundScope,
                boundSpaceID: boundSpaceID
              ) {
                appModel.showToast("已为「\(consumable.name)」补货 +\(quantity)。", forScope: boundScope, spaceID: boundSpaceID)
                dismiss()
              } else {
                errorMessage = appModel.consumablesStore.errorMessage
              }
            }
          }
          .fontWeight(.semibold)
          .disabled(appModel.consumablesStore.isSubmitting)
        }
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

public struct ConsumableCalibrateSheet: View {
  @Bindable public var appModel: LedgerAppModel
  public let consumable: ConsumableDTO
  @Environment(\.dismiss) private var dismiss

  @State private var targetStock: Int
  @State private var errorMessage: String?

  private let boundScope: SessionScope?
  private let boundSpaceID: String?

  public init(appModel: LedgerAppModel, consumable: ConsumableDTO) {
    self.appModel = appModel
    self.consumable = consumable
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID
    _targetStock = State(initialValue: consumable.unopenedStock)
  }

  public var body: some View {
    NavigationStack {
      Form {
        if let errorMessage {
          Text(errorMessage).foregroundStyle(DesignTokens.danger)
        }
        Section("校准实际未开封库存") {
          LabeledContent("品名", value: consumable.name)
          Stepper("实际未开封库存：\(targetStock)", value: $targetStock, in: 0...999)
            .monospacedDigit()
        }
      }
      .navigationTitle("校准库存")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: PlatformToolbarRole.confirmation.placement) {
          Button("确认校准") {
            guard let boundScope, let boundSpaceID,
                  appModel.authStore.isCurrentScope(boundScope),
                  appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
            else {
              dismiss()
              return
            }
            Task {
              if await appModel.consumablesStore.calibrate(
                consumableID: consumable.id,
                unopenedStock: targetStock,
                boundScope: boundScope,
                boundSpaceID: boundSpaceID
              ) {
                appModel.showToast("已将「\(consumable.name)」库存校准为 \(targetStock)。", forScope: boundScope, spaceID: boundSpaceID)
                dismiss()
              } else {
                errorMessage = appModel.consumablesStore.errorMessage
              }
            }
          }
          .fontWeight(.semibold)
          .disabled(appModel.consumablesStore.isSubmitting)
        }
      }
      .onChange(of: appModel.modalResetGeneration) { _, _ in dismiss() }
    }
    #if os(macOS)
    .frame(minWidth: 400, minHeight: 240)
    #else
    .presentationDetents([.medium])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }
}

public struct ConsumableClaimSheet: View {
  @Bindable public var appModel: LedgerAppModel
  public let purchase: UnclaimedConsumablePurchaseDTO
  @Environment(\.dismiss) private var dismiss

  @State private var mode: Int = 0
  @State private var selectedConsumableID: String = ""
  @State private var newNameText: String
  @State private var errorMessage: String?

  private let boundScope: SessionScope?
  private let boundSpaceID: String?

  public init(appModel: LedgerAppModel, purchase: UnclaimedConsumablePurchaseDTO) {
    self.appModel = appModel
    self.purchase = purchase
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID
    _newNameText = State(initialValue: purchase.title)
  }

  public var body: some View {
    let activeConsumables = appModel.consumablesStore.consumables.filter(\.isActive)
    NavigationStack {
      Form {
        if let errorMessage {
          Text(errorMessage).foregroundStyle(DesignTokens.danger)
        }
        Section("待认领采购") {
          LabeledContent("商品", value: purchase.title)
          LabeledContent("购入日期", value: purchase.paidOn).monospacedDigit()
          LabeledContent("数量", value: "+\(purchase.quantity)").monospacedDigit()
        }
        Section("认领方式") {
          Picker("目标品目", selection: $mode) {
            Text("关联已有品目").tag(0)
            Text("新建品目并入库").tag(1)
          }
          .pickerStyle(.segmented)

          if mode == 0 {
            Picker("已有消耗品", selection: $selectedConsumableID) {
              Text("请选择").tag("")
              ForEach(activeConsumables) { c in
                Text("\(c.name)（库存 \(c.unopenedStock)）").tag(c.id)
              }
            }
          } else {
            TextField("新消耗品名称", text: $newNameText)
          }
        }
      }
      .navigationTitle("认领采购入库")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: PlatformToolbarRole.confirmation.placement) {
          Button("确认认领") {
            guard let boundScope, let boundSpaceID,
                  appModel.authStore.isCurrentScope(boundScope),
                  appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
            else {
              dismiss()
              return
            }
            let targetID = mode == 0 ? selectedConsumableID : nil
            let newName = mode == 1 ? newNameText.trimmingCharacters(in: .whitespacesAndNewlines) : nil
            if mode == 0 && (targetID?.isEmpty ?? true) {
              errorMessage = "请选择要关联的活跃消耗品。"
              return
            }
            if mode == 1 && (newName?.isEmpty ?? true) {
              errorMessage = "请输入新消耗品名称。"
              return
            }
            Task {
              if await appModel.consumablesStore.claimPurchases(
                orderItemIDs: [purchase.orderItemID],
                consumableID: targetID,
                newConsumableName: newName,
                boundScope: boundScope,
                boundSpaceID: boundSpaceID
              ) {
                appModel.showToast("采购已认领并计入消耗品库存。", forScope: boundScope, spaceID: boundSpaceID)
                dismiss()
              } else {
                errorMessage = appModel.consumablesStore.errorMessage
              }
            }
          }
          .fontWeight(.semibold)
          .disabled(appModel.consumablesStore.isSubmitting)
        }
      }
      .onAppear {
        if activeConsumables.isEmpty {
          mode = 1
        } else if selectedConsumableID.isEmpty {
          selectedConsumableID = activeConsumables.first?.id ?? ""
        }
      }
      .onChange(of: appModel.modalResetGeneration) { _, _ in dismiss() }
    }
    #if os(macOS)
    .frame(minWidth: 440, minHeight: 340)
    #else
    .presentationDetents([.medium, .large])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }
}

private struct ConsumableOptionalTitleModifier: ViewModifier {
  let title: String?
  func body(content: Content) -> some View {
    if let title {
      content.navigationTitle(title).inlineNavigationTitleStyle()
    } else {
      content
    }
  }
}
