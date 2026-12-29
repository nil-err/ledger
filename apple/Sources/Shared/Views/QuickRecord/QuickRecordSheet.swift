import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

public struct QuickRecordSheet: View {
  @Bindable public var appModel: LedgerAppModel
  @Environment(\.dismiss) private var dismiss

  @State private var kind: QuickRecordKind
  @State private var amountText: String = ""
  @State private var baseAmountText: String = ""
  @State private var titleText: String = ""
  @State private var merchantOrCounterparty: String = ""
  @State private var noteText: String = ""
  @State private var selectedDate: Date = Date()
  @State private var currencyCode: String = "CNY"

  // Expense fields
  @State private var selectedExpenseCategoryID: String = ""
  @State private var selectedFundingAccountID: String = ""
  @State private var selectedChannelAccountID: String = ""
  @State private var selectedBeneficiaryID: String = ""
  @State private var accountingType: AccountingType = .dailyExpense
  @State private var createFixedAsset: Bool = true
  @State private var consumableQuantity: Int = 1
  @State private var consumableChoiceMode: ConsumableChoiceMode = .none
  @State private var selectedConsumableID: String = ""
  @State private var newConsumableName: String = ""

  // Income fields
  @State private var incomeType: IncomeType = .realIncome
  @State private var selectedIncomeCategoryID: String = ""

  // Transfer fields
  @State private var fromAccountID: String = ""
  @State private var toAccountID: String = ""
  @State private var transferType: TransferType = .creditRepayment

  // Refund fields
  @State private var selectedRefundOrderItemID: String = ""

  // Receipts (Stage 2)
  @State private var pendingAttachments: [PendingUploadAttachment] = []
  @State private var selectedPhotoItems: [PhotosPickerItem] = []
  @State private var isFileImporterPresented = false
  @State private var isCameraPresented = false
  @State private var isDropTargeted = false

  // Submission state
  @State private var submissionKey: String = "app_\(UUID().uuidString.lowercased())"
  @State private var lastPayloadSignature: String = ""
  @State private var isSubmitting = false
  @State private var validationError: String?
  @State private var partialFailureDraft: OutboxDraft?
  /// R2 P1-5: Frozen state when Stage 1 ALREADY committed on the server but local Outbox persistence failed.
  /// Locks all form fields & original `idempotencyKey` and only permits local persistence/attachment retry or dismiss+refresh.
  @State private var unpersistedCommittedState: (draft: OutboxDraft, message: String)?

  @FocusState private var isAmountFocused: Bool

  private enum ConsumableChoiceMode: String, CaseIterable, Identifiable {
    case none
    case existing
    case createNew

    var id: String { rawValue }
    var label: String {
      switch self {
      case .none: return "暂不关联（稍后认领）"
      case .existing: return "关联已有品目"
      case .createNew: return "新建消耗品"
      }
    }
  }

  // Final polish #3: Bind opening spaceID + SessionScope so a cross-space switch can NEVER stage/submit into Space B.
  private let boundSpaceID: String?
  private let boundScope: SessionScope?

  public init(appModel: LedgerAppModel, initialKind: QuickRecordKind = .expense) {
    self.appModel = appModel
    _kind = State(initialValue: initialKind)
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpace?.id
    self.boundScope = appModel.authStore.currentScope
  }

  private var space: SpaceDTO? { appModel.authStore.activeSession?.activeSpace }
  private var isBoundSpaceStillActive: Bool {
    guard let boundSpaceID,
          let boundScope,
          appModel.authStore.isCurrentScope(boundScope),
          let activeSpaceID = appModel.authStore.activeSession?.activeSpace?.id
    else {
      return false
    }
    return activeSpaceID == boundSpaceID
  }
  private var dicts: SpaceDictionariesSnapshot { appModel.overviewStore.dictionaries }
  private var baseCurrency: String { space?.baseCurrency ?? "CNY" }
  private var spaceTimezoneID: String { space?.timezone ?? "Asia/Shanghai" }
  private var spaceTimeZone: TimeZone { SpaceDateHelper.timeZone(for: spaceTimezoneID) }
  private var spaceCalendar: Calendar { SpaceDateHelper.calendar(for: spaceTimezoneID) }
  private var isForeignCurrency: Bool {
    currencyCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() != baseCurrency
  }

  private var isFormFrozenAfterServerCommit: Bool {
    partialFailureDraft != nil || unpersistedCommittedState != nil
  }

  public var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
          if let unpersisted = unpersistedCommittedState {
            committedLocallyUnpersistedCard(unpersisted.draft, message: unpersisted.message)
          } else if let partial = partialFailureDraft {
            partialAttachmentRecoveryCard(partial)
          } else {
            formBody
          }
        }
        .padding(DesignTokens.Spacing.lg)
      }
      .environment(\.timeZone, spaceTimeZone)
      .environment(\.calendar, spaceCalendar)
      .ledgerCanvasBackground()
      .navigationTitle("记一笔")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("关闭") {
            if unpersistedCommittedState != nil {
              Task { await appModel.overviewStore.refresh(includeDictionaries: false) }
            }
            dismiss()
          }
        }
        if !isFormFrozenAfterServerCommit {
          ToolbarItem(placement: PlatformToolbarRole.confirmation.placement) {
            Button {
              Task { await submit() }
            } label: {
              if isSubmitting {
                ProgressView().controlSize(.small)
              } else {
                Text("保存").fontWeight(.semibold)
              }
            }
            .disabled(isSubmitting)
          }
        }
      }
      .task {
        if dicts.accounts.isEmpty {
          await appModel.overviewStore.loadDictionariesIfNeeded()
        }
        seedDefaults()
        isAmountFocused = true
      }
      .fileImporter(
        isPresented: $isFileImporterPresented,
        allowedContentTypes: [.image, .pdf],
        allowsMultipleSelection: true
      ) { result in
        handleImportedFiles(result)
      }
      .onChange(of: selectedPhotoItems) { _, newItems in
        guard !newItems.isEmpty else { return }
        Task {
          await handlePhotoItems(newItems)
          selectedPhotoItems = []
        }
      }
      #if os(iOS)
      .sheet(isPresented: $isCameraPresented) {
        IOSCameraPicker { captured in
          isCameraPresented = false
          if let captured {
            appendAttachment(captured)
          }
        }
        .ledgerPrivacyProtected(authStore: appModel.authStore)
      }
      #endif
      .onChange(of: appModel.authStore.shouldObscureContent) { _, obscured in
        if obscured {
          isCameraPresented = false
          isFileImporterPresented = false
        }
      }
      .onChange(of: appModel.authStore.activeSession?.activeSpaceID) { _, _ in
        // Final polish #3: Immediately dismiss open record form when active space changes!
        if !isBoundSpaceStillActive && !isFormFrozenAfterServerCommit {
          dismiss()
        }
      }
      .onChange(of: appModel.authStore.sessionGen) { _, _ in
        if !isBoundSpaceStillActive && !isFormFrozenAfterServerCommit {
          dismiss()
        }
      }
    }
    #if os(macOS)
    .frame(minWidth: 520, idealWidth: 560, minHeight: 560)
    #else
    .presentationDetents([.large])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }

  private var formBody: some View {
    VStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
      Picker("记账类型", selection: $kind) {
        ForEach(QuickRecordKind.allCases) { item in
          Text(item.label).tag(item)
        }
      }
      .pickerStyle(.segmented)
      .labelsHidden()
      .onChange(of: kind) { _, _ in
        validationError = nil
        rotateKeyForPayloadChange()
      }

      if let space {
        HStack {
          Label(space.name, systemImage: space.kind == .household ? "house" : "person")
            .font(LedgerFont.meta)
            .foregroundStyle(DesignTokens.textSecondary)
          Spacer()
          Text("本位币 \(space.baseCurrency) · \(space.timezone)")
            .font(LedgerFont.monoMeta)
            .foregroundStyle(DesignTokens.textTertiary)
        }
      }

      amountHeroCard

      if let validationError, !validationError.isEmpty {
        LedgerBanner(tone: .danger, icon: "exclamationmark.triangle.fill", title: "请检查填写内容", detail: validationError)
      }

      switch kind {
      case .expense:
        expenseFieldsCard
        receiptAttachmentCard
      case .income:
        incomeFieldsCard
      case .transfer:
        transferFieldsCard
      case .refund:
        refundFieldsCard
      }

      extraOptionsDisclosure

      Button {
        Task { await submit() }
      } label: {
        HStack(spacing: DesignTokens.Spacing.sm) {
          if isSubmitting {
            ProgressView().controlSize(.small).tint(DesignTokens.textOnFill)
          }
          Text("保存\(kind.label)")
        }
        .frame(maxWidth: .infinity)
      }
      .buttonStyle(LedgerPrimaryButtonStyle())
      .disabled(isSubmitting)
    }
  }

  private var amountHeroCard: some View {
    LedgerCard(topAccent: DesignTokens.brand) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        Text("金额（整数分精确解析，零浮点误差）")
          .font(LedgerFont.meta)
          .foregroundStyle(DesignTokens.textSecondary)
        HStack(alignment: .firstTextBaseline, spacing: DesignTokens.Spacing.sm) {
          Text(MoneyFormatter.currencyPrefix(for: currencyCode))
            .font(LedgerFont.heroAmount)
            .foregroundStyle(DesignTokens.textSecondary)
          TextField("0.00", text: $amountText)
            .textFieldStyle(.plain)
            .font(LedgerFont.heroAmount)
            .foregroundStyle(DesignTokens.textPrimary)
            .ledgerNumericKeyboard()
            .focused($isAmountFocused)
        }
        .padding(.vertical, 4)

        if isForeignCurrency {
          Divider().overlay(DesignTokens.borderSubtle)
          HStack(spacing: DesignTokens.Spacing.sm) {
            Text("折合本位币（\(baseCurrency)）")
              .font(LedgerFont.secondary)
              .foregroundStyle(DesignTokens.textSecondary)
            TextField("实结金额", text: $baseAmountText)
              .textFieldStyle(.plain)
              .font(LedgerFont.body.monospacedDigit())
              .ledgerNumericKeyboard()
              .ledgerInputFieldStyle()
          }
        }
      }
    }
  }

  private var expenseFieldsCard: some View {
    let expOptions = FlatCategoryOption.flatten(dicts.expenseCategories)
    return LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        fieldRow("消费内容") {
          TextField("例如：午餐咖啡 / 地铁出行", text: $titleText)
            .textFieldStyle(.plain)
            .ledgerInputFieldStyle()
        }

        fieldRow("支出分类") {
          Picker("支出分类", selection: $selectedExpenseCategoryID) {
            Text("请选择分类").tag("")
            ForEach(expOptions) { opt in
              Text(opt.displayLabel).tag(opt.id)
            }
          }
          .labelsHidden()
        }

        fieldRow("资金账户") {
          Picker("资金账户", selection: $selectedFundingAccountID) {
            Text("暂不指定（进入待核对）").tag("")
            ForEach(dicts.fundingAccounts) { acct in
              Text("\(acct.name) (\(acct.currency))").tag(acct.id)
            }
          }
          .labelsHidden()
          .onChange(of: selectedFundingAccountID) { _, nextID in
            if let acct = dicts.fundingAccounts.first(where: { $0.id == nextID }) {
              currencyCode = acct.currency
            }
          }
        }

        fieldRow("消费日期") {
          DatePicker("消费日期", selection: $selectedDate, displayedComponents: .date)
            .labelsHidden()
        }

        VStack(alignment: .leading, spacing: 6) {
          Text("消费口径")
            .font(LedgerFont.secondary.weight(.medium))
            .foregroundStyle(DesignTokens.textSecondary)
          ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: DesignTokens.Spacing.sm) {
              ForEach(AccountingType.allCases) { type in
                let selected = accountingType == type
                Button {
                  accountingType = type
                } label: {
                  Text(type.label)
                    .font(selected ? LedgerFont.secondary.weight(.semibold) : LedgerFont.secondary)
                    .foregroundStyle(selected ? DesignTokens.brand : DesignTokens.textSecondary)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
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

        if accountingType == .assetPurchase {
          Toggle("同时自动建档固定资产（默认开启）", isOn: $createFixedAsset)
            .font(LedgerFont.body)
            .tint(DesignTokens.brandFill)
        }

        if accountingType == .consumablePurchase {
          VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
            Stepper("购入数量：\(consumableQuantity)", value: $consumableQuantity, in: 1...999)
              .font(LedgerFont.body.monospacedDigit())

            Picker("关联日用消耗品", selection: $consumableChoiceMode) {
              ForEach(ConsumableChoiceMode.allCases) { mode in
                Text(mode.label).tag(mode)
              }
            }

            if consumableChoiceMode == .existing {
              Picker("选择已有消耗品", selection: $selectedConsumableID) {
                Text("请选择消耗品").tag("")
                ForEach(dicts.consumables) { item in
                  Text("\(item.name)（库存 \(item.unopenedStock)）").tag(item.id)
                }
              }
            } else if consumableChoiceMode == .createNew {
              TextField("输入新消耗品名称（例如：洗碗机凝珠）", text: $newConsumableName)
                .textFieldStyle(.plain)
                .ledgerInputFieldStyle()
            }
          }
          .padding(DesignTokens.Spacing.md)
          .background(
            DesignTokens.bgSubtle,
            in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous)
          )
        }
      }
    }
  }

  private var receiptAttachmentCard: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text("小票与发票附件（可选，最多 5 个）")
              .font(LedgerFont.sectionTitle)
              .foregroundStyle(DesignTokens.textPrimary)
            Text("两阶段幂等提交：账目入账后再上传小票；若小票上传失败仅补传小票，绝不重复记账。")
              .font(LedgerFont.meta)
              .foregroundStyle(DesignTokens.textTertiary)
          }
          Spacer()
        }

        HStack(spacing: DesignTokens.Spacing.sm) {
          #if os(iOS)
          if IOSCameraPicker.isCameraAvailable {
            Button {
              isCameraPresented = true
            } label: {
              Label("拍小票", systemImage: "camera")
            }
            .buttonStyle(LedgerSecondaryButtonStyle())
            .disabled(pendingAttachments.count >= 5)
          }
          #endif

          PhotosPicker(
            selection: $selectedPhotoItems,
            maxSelectionCount: max(1, 5 - pendingAttachments.count),
            matching: .images
          ) {
            Label("相册", systemImage: "photo.on.rectangle")
              .font(LedgerFont.rowTitle)
              .foregroundStyle(DesignTokens.textPrimary)
              .padding(.horizontal, DesignTokens.Spacing.md)
              .padding(.vertical, 9)
              .frame(minHeight: 38)
              .background(
                DesignTokens.bgSurface,
                in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous)
              )
              .overlay(
                RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous)
                  .strokeBorder(DesignTokens.borderStrong, lineWidth: 1)
              )
          }
          .buttonStyle(.plain)
          .disabled(pendingAttachments.count >= 5)

          Button {
            isFileImporterPresented = true
          } label: {
            Label("文件 / PDF", systemImage: "doc.badge.plus")
          }
          .buttonStyle(LedgerSecondaryButtonStyle())
          .disabled(pendingAttachments.count >= 5)
        }

        #if os(macOS)
        RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous)
          .strokeBorder(
            isDropTargeted ? DesignTokens.brand : DesignTokens.borderStrong,
            style: StrokeStyle(lineWidth: 1.2, dash: [5, 4])
          )
          .background(
            (isDropTargeted ? DesignTokens.brandSoft : DesignTokens.bgSubtle),
            in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous)
          )
          .frame(height: 52)
          .overlay(
            Label("可将图片或 PDF 小票直接拖拽至此处", systemImage: "arrow.down.doc")
              .font(LedgerFont.secondary)
              .foregroundStyle(isDropTargeted ? DesignTokens.brand : DesignTokens.textSecondary)
          )
          .dropDestination(for: URL.self) { urls, _ in
            handleDroppedURLs(urls)
            return true
          } isTargeted: { targeted in
            isDropTargeted = targeted
          }
        #endif

        if !pendingAttachments.isEmpty {
          VStack(spacing: DesignTokens.Spacing.xs) {
            ForEach(pendingAttachments) { file in
              HStack(spacing: DesignTokens.Spacing.sm) {
                Image(systemName: file.mimeType == "application/pdf" ? "doc.richtext" : "photo")
                  .foregroundStyle(DesignTokens.brand)
                Text(file.filename)
                  .font(LedgerFont.secondary)
                  .foregroundStyle(DesignTokens.textPrimary)
                  .lineLimit(1)
                  .truncationMode(.middle)
                Spacer()
                Text(file.formattedSize)
                  .font(LedgerFont.monoMeta)
                  .foregroundStyle(DesignTokens.textTertiary)
                Button {
                  pendingAttachments.removeAll { $0.id == file.id }
                } label: {
                  Image(systemName: "xmark.circle.fill")
                    .foregroundStyle(DesignTokens.textTertiary)
                }
                .buttonStyle(.plain)
              }
              .padding(.horizontal, DesignTokens.Spacing.sm)
              .padding(.vertical, 6)
              .background(
                DesignTokens.bgSubtle,
                in: RoundedRectangle(cornerRadius: DesignTokens.Radius.xs, style: .continuous)
              )
            }
          }
        }
      }
    }
  }

  private var incomeFieldsCard: some View {
    let incomeCats = FlatCategoryOption.flatten(dicts.incomeCategories)
    return LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        fieldRow("收入标题") {
          TextField("例如：月度工资 / 闲置出售", text: $titleText)
            .textFieldStyle(.plain)
            .ledgerInputFieldStyle()
        }
        fieldRow("付款方 / 来源") {
          TextField("例如：公司 / 交易对方", text: $merchantOrCounterparty)
            .textFieldStyle(.plain)
            .ledgerInputFieldStyle()
        }
        fieldRow("收入类型") {
          Picker("收入类型", selection: $incomeType) {
            ForEach(IncomeType.allCases) { type in
              Text(type.label).tag(type)
            }
          }
          .labelsHidden()
        }
        fieldRow("收入分类") {
          Picker("收入分类", selection: $selectedIncomeCategoryID) {
            Text("请选择收入分类").tag("")
            ForEach(incomeCats) { opt in
              Text(opt.displayLabel).tag(opt.id)
            }
          }
          .labelsHidden()
        }
        fieldRow("入账账户") {
          Picker("入账账户", selection: $selectedFundingAccountID) {
            Text("暂不指定（进入待核对）").tag("")
            ForEach(dicts.fundingAccounts) { acct in
              Text("\(acct.name) (\(acct.currency))").tag(acct.id)
            }
          }
          .labelsHidden()
        }
        fieldRow("入账日期") {
          DatePicker("入账日期", selection: $selectedDate, displayedComponents: .date)
            .labelsHidden()
        }
      }
    }
  }

  private var transferFieldsCard: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        fieldRow("流转类型") {
          Picker("流转类型", selection: $transferType) {
            ForEach(TransferType.allCases) { type in
              Text(type.label).tag(type)
            }
          }
          .labelsHidden()
        }
        fieldRow("转出资金账户") {
          Picker("转出账户", selection: $fromAccountID) {
            Text("请选择转出账户").tag("")
            ForEach(dicts.fundingAccounts) { acct in
              Text("\(acct.name) (\(acct.currency))").tag(acct.id)
            }
          }
          .labelsHidden()
        }
        fieldRow("转入资金账户") {
          Picker("转入账户", selection: $toAccountID) {
            Text("请选择转入账户").tag("")
            ForEach(dicts.fundingAccounts) { acct in
              Text("\(acct.name) (\(acct.currency))").tag(acct.id)
            }
          }
          .labelsHidden()
        }
        fieldRow("流转日期") {
          DatePicker("流转日期", selection: $selectedDate, displayedComponents: .date)
            .labelsHidden()
        }
      }
    }
  }

  private var refundFieldsCard: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        fieldRow("关联原消费（可选）") {
          Picker("关联原消费", selection: $selectedRefundOrderItemID) {
            Text("暂不关联（登记为待核退款）").tag("")
            ForEach(appModel.overviewStore.items.prefix(30)) { item in
              Text("\(item.paidOn) · \(item.title) (\(MoneyFormatter.format(item.netBaseCents, currency: item.baseCurrency)))")
                .tag(item.id)
            }
          }
          .labelsHidden()
        }
        fieldRow("退款商户 / 来源") {
          TextField("例如：电商平台 / 商户名", text: $merchantOrCounterparty)
            .textFieldStyle(.plain)
            .ledgerInputFieldStyle()
        }
        fieldRow("退回账户（可选）") {
          Picker("退回账户", selection: $selectedFundingAccountID) {
            Text("暂不指定").tag("")
            ForEach(dicts.fundingAccounts) { acct in
              Text("\(acct.name) (\(acct.currency))").tag(acct.id)
            }
          }
          .labelsHidden()
        }
        fieldRow("退款日期") {
          DatePicker("退款日期", selection: $selectedDate, displayedComponents: .date)
            .labelsHidden()
        }
      }
    }
  }

  private var extraOptionsDisclosure: some View {
    LedgerCard {
      DisclosureGroup("更多选项（商户、支付渠道、消费人、币种、备注）") {
        VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
          if kind == .expense {
            fieldRow("商户名（选填，默认同消费内容）") {
              TextField("商户名", text: $merchantOrCounterparty)
                .textFieldStyle(.plain)
                .ledgerInputFieldStyle()
            }
          }
          if kind != .transfer && !dicts.paymentChannels.isEmpty {
            fieldRow("支付渠道") {
              Picker("支付渠道", selection: $selectedChannelAccountID) {
                Text("无渠道 / 直连").tag("")
                ForEach(dicts.paymentChannels) { ch in
                  Text(ch.name).tag(ch.id)
                }
              }
              .labelsHidden()
            }
          }
          if (kind == .expense || kind == .income) && !dicts.beneficiaries.isEmpty {
            fieldRow("消费人 / 归属人") {
              Picker("消费人", selection: $selectedBeneficiaryID) {
                Text("默认").tag("")
                ForEach(dicts.beneficiaries) { b in
                  Text(b.name).tag(b.id)
                }
              }
              .labelsHidden()
            }
          }
          fieldRow("交易币种（ISO 三字母）") {
            TextField("CNY", text: $currencyCode)
              .textFieldStyle(.plain)
              .ledgerUsernameKeyboard()
              .ledgerInputFieldStyle()
          }
          fieldRow("备注") {
            TextField("可选备注", text: $noteText)
              .textFieldStyle(.plain)
              .ledgerInputFieldStyle()
          }
        }
        .padding(.top, DesignTokens.Spacing.md)
      }
      .font(LedgerFont.secondary.weight(.medium))
      .foregroundStyle(DesignTokens.textSecondary)
    }
  }

  private func committedLocallyUnpersistedCard(_ draft: OutboxDraft, message: String) -> some View {
    LedgerCard(topAccent: DesignTokens.warning) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        LedgerBanner(
          tone: .warning,
          icon: "checkmark.seal.fill",
          title: "服务端已入账，仅本地记录/附件待补保存",
          detail: "服务端已确认创建账目（ID：\(draft.confirmedRecord?.resourceID ?? "-")，原幂等键已冻结：\(draft.idempotencyKey)），仅本地状态写入受阻（\(message)）。表单已锁定，绝不会重复触发记账。"
        )
        HStack(spacing: DesignTokens.Spacing.md) {
          Button("关闭并返回刷新") {
            Task { await appModel.overviewStore.refresh(includeDictionaries: false) }
            dismiss()
          }
          .buttonStyle(LedgerSecondaryButtonStyle())

          Button("重试本地保存与附件上传") {
            Task {
              isSubmitting = true
              defer { isSubmitting = false }
              let outcome = await appModel.outboxCoordinator.retryLocalPersistenceAndAttachments(for: draft)
              handleOutcome(outcome)
            }
          }
          .buttonStyle(LedgerPrimaryButtonStyle())
          .disabled(isSubmitting)
        }
      }
    }
  }

  private func partialAttachmentRecoveryCard(_ draft: OutboxDraft) -> some View {
    LedgerCard(topAccent: DesignTokens.warning) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        LedgerBanner(
          tone: .warning,
          icon: "checkmark.seal.fill",
          title: "账单已正式入账 · 部分小票待补传",
          detail: draft.lastErrorMessage ?? "阶段 1 账目已确认成功，重试仅补传失败小票，不会重复记账。"
        )
        HStack(spacing: DesignTokens.Spacing.md) {
          Button("稍后在草稿队列补传") {
            dismiss()
          }
          .buttonStyle(LedgerSecondaryButtonStyle())

          Button("立即重试上传小票") {
            Task {
              isSubmitting = true
              defer { isSubmitting = false }
              let outcome = await appModel.outboxCoordinator.submitDraft(id: draft.id)
              handleOutcome(outcome)
            }
          }
          .buttonStyle(LedgerPrimaryButtonStyle())
          .disabled(isSubmitting)
        }
      }
    }
  }

  private func fieldRow<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(title)
        .font(LedgerFont.secondary.weight(.medium))
        .foregroundStyle(DesignTokens.textSecondary)
      content()
    }
  }

  private func seedDefaults() {
    currencyCode = baseCurrency
    selectedDate = SpaceDateHelper.defaultPickerDate(
      now: appModel.authStore.clock(),
      timezoneIdentifier: spaceTimezoneID
    )
    if selectedExpenseCategoryID.isEmpty {
      let opts = FlatCategoryOption.flatten(dicts.expenseCategories)
      selectedExpenseCategoryID = opts.first(where: { $0.displayLabel.contains("餐饮") })?.id ?? opts.first?.id ?? ""
    }
    if selectedIncomeCategoryID.isEmpty {
      selectedIncomeCategoryID = FlatCategoryOption.flatten(dicts.incomeCategories).first?.id ?? ""
    }
    if selectedFundingAccountID.isEmpty, let firstAcct = dicts.fundingAccounts.first {
      selectedFundingAccountID = firstAcct.id
      currencyCode = firstAcct.currency
    }
    if fromAccountID.isEmpty, dicts.fundingAccounts.count >= 2 {
      fromAccountID = dicts.fundingAccounts[0].id
      toAccountID = dicts.fundingAccounts[1].id
    }
  }

  private func rotateKeyForPayloadChange() {
    guard !isFormFrozenAfterServerCommit else { return }
    submissionKey = "app_\(UUID().uuidString.lowercased())"
    lastPayloadSignature = ""
  }

  private func submit() async {
    // R2 P1-5 hard guard: once Stage 1 committed on server, form & key are frozen — NEVER trigger another POST!
    guard !isFormFrozenAfterServerCommit else { return }
    // Final polish #3 hard guard: boundSpaceID MUST match activeSpaceID before staging/submitting!
    guard isBoundSpaceStillActive, let space, space.id == boundSpaceID else {
      dismiss()
      return
    }
    validationError = nil

    let amountCents: Int64
    do {
      amountCents = try MoneyFormatter.parseMajorToCents(amountText, allowNegative: false, allowZero: false)
    } catch {
      validationError = error.localizedDescription
      return
    }

    let normalizedCurrency = currencyCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
    guard normalizedCurrency.count == 3, normalizedCurrency.allSatisfy(\.isASCII) else {
      validationError = "币种需为三个大写字母，例如 CNY。"
      return
    }

    var baseAmountCents: Int64?
    if normalizedCurrency != space.baseCurrency {
      do {
        baseAmountCents = try MoneyFormatter.parseMajorToCents(baseAmountText, allowNegative: false, allowZero: false)
      } catch {
        validationError = "外币交易必须填写折合本位币（\(space.baseCurrency)）实结金额。"
        return
      }
    }

    let dateYMD = SpaceDateHelper.calendarDate(from: selectedDate, timezoneIdentifier: space.timezone)
    let trimmedNote = noteText.trimmingCharacters(in: .whitespacesAndNewlines)
    let optionalNote = trimmedNote.isEmpty ? nil : trimmedNote

    let signature = "\(kind.rawValue)|\(amountCents)|\(normalizedCurrency)|\(titleText)|\(dateYMD)|\(selectedExpenseCategoryID)|\(selectedFundingAccountID)|\(fromAccountID)|\(toAccountID)"
    if !lastPayloadSignature.isEmpty && lastPayloadSignature != signature {
      submissionKey = "app_\(UUID().uuidString.lowercased())"
    }
    lastPayloadSignature = signature

    let payload: OutboxRecordPayload
    switch kind {
    case .expense:
      let title = titleText.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !title.isEmpty else {
        validationError = "请填写消费内容。"
        return
      }
      guard !selectedExpenseCategoryID.isEmpty else {
        validationError = "请选择支出分类。"
        return
      }
      let merchant = merchantOrCounterparty.trimmingCharacters(in: .whitespacesAndNewlines)
      var consumableID: String?
      var newConsumable: String?
      if accountingType == .consumablePurchase {
        switch consumableChoiceMode {
        case .none:
          break
        case .existing:
          guard !selectedConsumableID.isEmpty else {
            validationError = "请选择要关联的日用消耗品。"
            return
          }
          consumableID = selectedConsumableID
        case .createNew:
          let trimmedName = newConsumableName.trimmingCharacters(in: .whitespacesAndNewlines)
          guard !trimmedName.isEmpty else {
            validationError = "请输入新建消耗品的名称。"
            return
          }
          newConsumable = trimmedName
        }
      }
      let req = PurchaseRecordRequest(
        idempotencyKey: submissionKey,
        merchantName: merchant.isEmpty ? title : merchant,
        title: title,
        categoryID: selectedExpenseCategoryID,
        accountingType: accountingType,
        amountCents: amountCents,
        paymentCurrency: normalizedCurrency,
        orderCurrency: normalizedCurrency,
        fundingAccountID: selectedFundingAccountID.isEmpty ? nil : selectedFundingAccountID,
        channelAccountID: selectedChannelAccountID.isEmpty ? nil : selectedChannelAccountID,
        beneficiaryID: selectedBeneficiaryID.isEmpty ? nil : selectedBeneficiaryID,
        baseAmountCents: baseAmountCents,
        paidOn: dateYMD,
        createFixedAsset: accountingType == .assetPurchase ? createFixedAsset : nil,
        consumableID: consumableID,
        newConsumableName: newConsumable,
        quantity: accountingType == .consumablePurchase ? consumableQuantity : nil,
        note: optionalNote
      )
      payload = .expense(req)

    case .income:
      let title = titleText.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !title.isEmpty else {
        validationError = "请填写收入标题。"
        return
      }
      guard !selectedIncomeCategoryID.isEmpty else {
        validationError = "请选择收入分类。"
        return
      }
      let counterparty = merchantOrCounterparty.trimmingCharacters(in: .whitespacesAndNewlines)
      let req = IncomeRecordRequest(
        idempotencyKey: submissionKey,
        title: title,
        counterpartyName: counterparty.isEmpty ? title : counterparty,
        incomeType: incomeType,
        categoryID: selectedIncomeCategoryID,
        destinationAccountID: selectedFundingAccountID.isEmpty ? nil : selectedFundingAccountID,
        channelAccountID: selectedChannelAccountID.isEmpty ? nil : selectedChannelAccountID,
        beneficiaryID: selectedBeneficiaryID.isEmpty ? nil : selectedBeneficiaryID,
        currency: normalizedCurrency,
        amountCents: amountCents,
        baseAmountCents: baseAmountCents,
        receivedOn: dateYMD,
        note: optionalNote
      )
      payload = .income(req)

    case .transfer:
      guard !fromAccountID.isEmpty, !toAccountID.isEmpty else {
        validationError = "请选择转出和转入资金账户。"
        return
      }
      guard fromAccountID != toAccountID else {
        validationError = "转出账户与转入账户不能相同。"
        return
      }
      let req = TransferRecordRequest(
        idempotencyKey: submissionKey,
        fromAccountID: fromAccountID,
        toAccountID: toAccountID,
        transferType: transferType,
        currency: normalizedCurrency,
        amountCents: amountCents,
        baseAmountCents: baseAmountCents,
        transferredOn: dateYMD,
        note: optionalNote
      )
      payload = .transfer(req)

    case .refund:
      let counterparty = merchantOrCounterparty.trimmingCharacters(in: .whitespacesAndNewlines)
      let req = RefundRecordRequest(
        idempotencyKey: submissionKey,
        amountCents: amountCents,
        currency: normalizedCurrency,
        orderItemID: selectedRefundOrderItemID.isEmpty ? nil : selectedRefundOrderItemID,
        counterpartyName: counterparty.isEmpty ? nil : counterparty,
        destinationAccountID: selectedFundingAccountID.isEmpty ? nil : selectedFundingAccountID,
        channelAccountID: selectedChannelAccountID.isEmpty ? nil : selectedChannelAccountID,
        baseAmountCents: baseAmountCents,
        refundedOn: dateYMD,
        note: optionalNote
      )
      payload = .refund(req)
    }

    // Final polish #3: Re-verify bound space right before staging/submitting into OutboxCoordinator!
    guard isBoundSpaceStillActive, space.id == boundSpaceID else {
      dismiss()
      return
    }

    isSubmitting = true
    defer { isSubmitting = false }

    do {
      let outcome = try await appModel.outboxCoordinator.submitNewRecord(
        space: space,
        payload: payload,
        attachments: kind == .expense ? pendingAttachments : [],
        idempotencyKey: submissionKey
      )
      handleOutcome(outcome)
    } catch {
      validationError = error.localizedDescription
    }
  }

  private func handleOutcome(_ outcome: QuickRecordSubmitOutcome) {
    switch outcome {
    case .confirmed:
      appModel.showToast("已正式入账，总览数据已同步刷新。")
      dismiss()
    case .savedOffline:
      appModel.showToast("网络不可用：已保存为未提交本地草稿（不计入正式总览）。")
      dismiss()
    case .recordConfirmedAttachmentsPartial(let draft, _):
      unpersistedCommittedState = nil
      partialFailureDraft = draft
    case .committedLocallyUnpersisted(let draft, _, let message):
      partialFailureDraft = nil
      unpersistedCommittedState = (draft, message)
    case .stoppedUnknownAfter7d(let draft):
      validationError = draft.lastErrorMessage ?? "已超过 7 天幂等窗口，请人工核对。"
    case .needsAttention(_, let message):
      validationError = message
    case .storageError(let message):
      validationError = message
    case .sessionInvalidated:
      dismiss()
    }
  }

  private func appendAttachment(_ attachment: PendingUploadAttachment) {
    // Final polish #3: Never stage receipts into a mismatched space after a space switch!
    guard isBoundSpaceStillActive else {
      dismiss()
      return
    }
    guard pendingAttachments.count < 5 else {
      validationError = "单笔最多附带 5 个小票文件。"
      return
    }
    guard attachment.data.count <= PendingUploadAttachment.maxSizeBytes else {
      validationError = "文件「\(attachment.filename)」超过 20 MiB 上限。"
      return
    }
    pendingAttachments.append(attachment)
  }

  private func handlePhotoItems(_ items: [PhotosPickerItem]) async {
    for item in items where pendingAttachments.count < 5 {
      guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
      let ext = item.supportedContentTypes.first?.preferredFilenameExtension ?? "jpg"
      let filename = "receipt-\(UUID().uuidString.prefix(6)).\(ext)"
      let mime = PendingUploadAttachment.inferMimeType(
        filename: filename,
        declared: item.supportedContentTypes.first?.preferredMIMEType
      ) ?? "image/jpeg"
      appendAttachment(PendingUploadAttachment(filename: filename, mimeType: mime, data: data))
    }
  }

  private func handleImportedFiles(_ result: Result<[URL], Error>) {
    guard case .success(let urls) = result else { return }
    handleDroppedURLs(urls)
  }

  private func handleDroppedURLs(_ urls: [URL]) {
    for url in urls where pendingAttachments.count < 5 {
      let accessed = url.startAccessingSecurityScopedResource()
      defer { if accessed { url.stopAccessingSecurityScopedResource() } }
      guard let data = try? Data(contentsOf: url),
            let mime = PendingUploadAttachment.inferMimeType(filename: url.lastPathComponent)
      else {
        validationError = "仅支持 JPEG、PNG、WebP、HEIC/HEIF 或 PDF 小票文件。"
        continue
      }
      appendAttachment(PendingUploadAttachment(filename: url.lastPathComponent, mimeType: mime, data: data))
    }
  }
}
