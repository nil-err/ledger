import QuickLook
import SwiftUI
import UniformTypeIdentifiers

/// Bound picker context for local statement PDF/image QuickLook reference inside `MonthlyEvidenceSheet`.
private struct BoundMonthlyReferenceContext: Equatable, Sendable {
  let expectedScope: SessionScope
  let spaceID: String
  let targetRowID: UUID?
  let isBankRow: Bool
}

private struct EditableSourceRow: Identifiable, Equatable {
  let id: UUID
  var sourcePlatform: String
  var sourceLayer: MonthlySourceLayer
  var sourceAccountID: String
  var currency: String
  var countText: String
  var amountText: String
  var reference: String

  init(
    id: UUID = UUID(),
    sourcePlatform: String = "wechat",
    sourceLayer: MonthlySourceLayer = .payerChannel,
    sourceAccountID: String = "",
    currency: String = "CNY",
    countText: String = "0",
    amountText: String = "0.00",
    reference: String = ""
  ) {
    self.id = id
    self.sourcePlatform = sourcePlatform
    self.sourceLayer = sourceLayer
    self.sourceAccountID = sourceAccountID
    self.currency = currency
    self.countText = countText
    self.amountText = amountText
    self.reference = reference
  }

  init(dto: SourceControlInputDTO) {
    self.id = UUID()
    self.sourcePlatform = dto.sourcePlatform
    self.sourceLayer = dto.sourceLayer
    self.sourceAccountID = dto.sourceAccountID
    self.currency = dto.currency
    self.countText = "\(dto.count)"
    self.amountText = MoneyFormatter.centsToDecimalInput(dto.amountCents)
    self.reference = dto.reference
  }
}

private struct EditableStatementRow: Identifiable, Equatable {
  let id: UUID
  var accountID: String
  var currency: String
  var reference: String
  var openingText: String
  var closingText: String
  var debitText: String
  var creditText: String

  init(
    id: UUID = UUID(),
    accountID: String = "",
    currency: String = "CNY",
    reference: String = "",
    openingText: String = "0.00",
    closingText: String = "0.00",
    debitText: String = "0.00",
    creditText: String = "0.00"
  ) {
    self.id = id
    self.accountID = accountID
    self.currency = currency
    self.reference = reference
    self.openingText = openingText
    self.closingText = closingText
    self.debitText = debitText
    self.creditText = creditText
  }

  init(dto: StatementEvidenceInputDTO) {
    self.id = UUID()
    self.accountID = dto.accountID
    self.currency = dto.currency
    self.reference = dto.reference
    self.openingText = MoneyFormatter.centsToDecimalInput(dto.openingCents)
    self.closingText = MoneyFormatter.centsToDecimalInput(dto.closingCents)
    self.debitText = MoneyFormatter.centsToDecimalInput(dto.debitCents)
    self.creditText = MoneyFormatter.centsToDecimalInput(dto.creditCents)
  }
}

/// Modal sheet for editing Monthly Reconciliation source control numbers & bank statement evidence,
/// with local QuickLook reference document preview (explicitly bound context & wiped on dismiss/lock).
public struct MonthlyEvidenceSheet: View {
  @Bindable public var appModel: LedgerAppModel
  public let boundScope: SessionScope
  public let boundSpaceID: String
  public let boundMonth: String

  @Environment(\.dismiss) private var dismiss

  @State private var sourceRows: [EditableSourceRow] = []
  @State private var statementRows: [EditableStatementRow] = []
  @State private var validationError: String?

  // Local QuickLook reference viewer (strictly bound to `(boundScope, boundSpaceID)`, wiped on disappear/lock)
  @State private var isReferenceImporterPresented = false
  @State private var boundPickerContext: BoundMonthlyReferenceContext?
  @State private var quickLookURL: URL?
  @State private var quickLookURLs: [URL] = []
  @State private var loadedReferenceFilename: String?
  @State private var isViewVisible = false

  public init(
    appModel: LedgerAppModel,
    boundScope: SessionScope,
    boundSpaceID: String,
    boundMonth: String? = nil
  ) {
    self.appModel = appModel
    self.boundScope = boundScope
    self.boundSpaceID = boundSpaceID
    self.boundMonth = boundMonth ?? appModel.monthlyStore.selectedMonth
  }

  private var store: MonthlyStore { appModel.monthlyStore }

  private var baseCurrency: String {
    store.preview?.after.baseCurrency ?? appModel.authStore.activeSession?.activeSpace?.baseCurrency ?? "CNY"
  }

  private var bankAccounts: [AccountDTO] {
    appModel.overviewStore.dictionaries.fundingAccounts.filter {
      $0.fundingSubtype == "debit_card" || $0.fundingSubtype == "credit_card"
    }
  }

  private var isBoundContextValid: Bool {
    appModel.authStore.isCurrentScope(boundScope)
      && appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
      && store.selectedMonth == boundMonth
      && !appModel.authStore.shouldObscureContent
  }

  public var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
          if let validationError {
            LedgerBanner(tone: .danger, icon: "exclamationmark.triangle.fill", title: "请检查凭证输入", detail: validationError)
          }

          localReferenceQuickLookCard
          sourcesSection
          bankStatementsSection
        }
        .padding(DesignTokens.Spacing.lg)
      }
      .ledgerCanvasBackground()
      .navigationTitle("月度对账凭证（\(store.selectedMonth)）")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("取消") { dismiss() }
        }
        ToolbarItemGroup(placement: .confirmationAction) {
          Button("仅预览") {
            Task { await apply(saveDraft: false) }
          }
          .disabled(store.isSubmitting || !store.evidenceDraftLoadState.isLoaded)

          Button("保存草稿并预览") {
            Task { await apply(saveDraft: true) }
          }
          .disabled(store.isSubmitting || !store.evidenceDraftLoadState.isLoaded)
        }
      }
    }
    #if os(macOS)
    .frame(minWidth: 620, minHeight: 540)
    #else
    .presentationDetents([.large])
    #endif
    .onAppear {
      isViewVisible = true
      sourceRows = store.editableSources.map(EditableSourceRow.init(dto:))
      statementRows = store.editableStatements.map(EditableStatementRow.init(dto:))
    }
    .onDisappear {
      isViewVisible = false
      teardownLocalQuickLook()
    }
    .onChange(of: appModel.modalResetGeneration) { _, _ in
      teardownLocalQuickLook()
      dismiss()
    }
    .onChange(of: appModel.authStore.shouldObscureContent) { _, obscured in
      if obscured {
        teardownLocalQuickLook()
        isReferenceImporterPresented = false
        dismiss()
      }
    }
    .quickLookPreview($quickLookURL, in: quickLookURLs)
    .fileImporter(
      isPresented: $isReferenceImporterPresented,
      allowedContentTypes: [.pdf, .image, .commaSeparatedText],
      allowsMultipleSelection: false
    ) { result in
      let ctx = boundPickerContext
      boundPickerContext = nil
      handleReferenceFileImport(result, context: ctx)
    }
  }

  // MARK: - Local Reference QuickLook Helper

  private var localReferenceQuickLookCard: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        HStack {
          Label("本地对账单参考预览（QuickLook）", systemImage: "doc.viewfinder")
            .font(LedgerFont.rowTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          Button("打开本地对账单") {
            openReferencePicker(targetRowID: nil, isBankRow: false)
          }
          .buttonStyle(LedgerSecondaryButtonStyle())
        }

        Text("可选取本机银行月结单 PDF、截图或 CSV 仅在本地 QuickLook 核对数字（文件不上传、关闭或锁屏即刻清理），也可一键回填文件名作为凭证编号。")
          .font(LedgerFont.meta)
          .foregroundStyle(DesignTokens.textSecondary)

        if let filename = loadedReferenceFilename, quickLookURL != nil {
          HStack {
            Image(systemName: "doc.richtext")
              .foregroundStyle(DesignTokens.brand)
            Text(filename)
              .font(LedgerFont.secondary)
              .foregroundStyle(DesignTokens.textPrimary)
              .lineLimit(1)
            Spacer()
            Button("再次预览") {
              if let first = quickLookURLs.first {
                quickLookURL = first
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

  // MARK: - Wallet / Source Control Inputs

  private var sourcesSection: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        HStack {
          Text("钱包与电商来源控制数（\(sourceRows.count)）")
            .font(LedgerFont.sectionTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          if let detected = store.preview?.after.sources, !detected.isEmpty {
            Button("从本月来源预填") {
              prefillSourcesFromPreview(detected)
            }
            .buttonStyle(LedgerSecondaryButtonStyle())
          }
          Button {
            sourceRows.append(EditableSourceRow(currency: baseCurrency))
          } label: {
            Label("添加来源", systemImage: "plus")
          }
          .buttonStyle(LedgerSecondaryButtonStyle())
        }

        if sourceRows.isEmpty {
          Text("尚未填写来源控制数。可点击「从本月来源预填」快速带入当前月份已识别的微信/支付宝账单。")
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textTertiary)
        } else {
          VStack(spacing: DesignTokens.Spacing.md) {
            ForEach($sourceRows) { $row in
              VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
                HStack {
                  TextField("平台（如 wechat / alipay）", text: $row.sourcePlatform)
                    .ledgerInputFieldStyle()
                  Picker("层级", selection: $row.sourceLayer) {
                    ForEach(MonthlySourceLayer.allCases) { layer in
                      Text(layer.label).tag(layer)
                    }
                  }
                  .labelsHidden()
                  Button(role: .destructive) {
                    sourceRows.removeAll { $0.id == row.id }
                  } label: {
                    Image(systemName: "trash")
                      .foregroundStyle(DesignTokens.danger)
                  }
                  .buttonStyle(.plain)
                }

                HStack(spacing: DesignTokens.Spacing.sm) {
                  TextField("来源账户标识", text: $row.sourceAccountID)
                    .ledgerInputFieldStyle()
                  TextField("币种", text: $row.currency)
                    .ledgerInputFieldStyle()
                    .frame(width: 84)
                }

                HStack(spacing: DesignTokens.Spacing.sm) {
                  TextField("笔数", text: $row.countText)
                    .ledgerInputFieldStyle()
                    .frame(width: 90)
                  TextField("控制总额（元）", text: $row.amountText)
                    .ledgerInputFieldStyle()
                }

                HStack(spacing: DesignTokens.Spacing.sm) {
                  TextField("凭证编号 / 文件名说明", text: $row.reference)
                    .ledgerInputFieldStyle()
                  Button("选文件填入") {
                    openReferencePicker(targetRowID: row.id, isBankRow: false)
                  }
                  .buttonStyle(LedgerSecondaryButtonStyle())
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

  // MARK: - Bank Statement Evidence Inputs

  private var bankStatementsSection: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        HStack {
          Text("银行卡月结单凭证（\(statementRows.count)）")
            .font(LedgerFont.sectionTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          if let balances = store.preview?.after.balances, !balances.isEmpty {
            Button("从本月银行卡预填") {
              prefillStatementsFromPreview(balances)
            }
            .buttonStyle(LedgerSecondaryButtonStyle())
          }
          Button {
            let defaultCard = bankAccounts.first
            statementRows.append(
              EditableStatementRow(
                accountID: defaultCard?.id ?? "",
                currency: defaultCard?.currency ?? baseCurrency
              )
            )
          } label: {
            Label("添加银行卡", systemImage: "plus")
          }
          .buttonStyle(LedgerSecondaryButtonStyle())
        }

        if statementRows.isEmpty {
          Text("尚未录入银行对账单期初/期末与借贷金额。")
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textTertiary)
        } else {
          VStack(spacing: DesignTokens.Spacing.md) {
            ForEach($statementRows) { $row in
              VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
                HStack {
                  if !bankAccounts.isEmpty {
                    Picker("银行账户", selection: $row.accountID) {
                      Text("选择银行账户").tag("")
                      ForEach(bankAccounts) { account in
                        Text("\(account.name)（\(account.currency)）").tag(account.id)
                      }
                    }
                    .labelsHidden()
                  } else {
                    TextField("银行账户 ID", text: $row.accountID)
                      .ledgerInputFieldStyle()
                  }

                  TextField("币种", text: $row.currency)
                    .ledgerInputFieldStyle()
                    .frame(width: 84)

                  Button(role: .destructive) {
                    statementRows.removeAll { $0.id == row.id }
                  } label: {
                    Image(systemName: "trash")
                      .foregroundStyle(DesignTokens.danger)
                  }
                  .buttonStyle(.plain)
                }

                HStack(spacing: DesignTokens.Spacing.sm) {
                  TextField("期初余额（元）", text: $row.openingText)
                    .ledgerInputFieldStyle()
                  TextField("期末余额（元）", text: $row.closingText)
                    .ledgerInputFieldStyle()
                }

                HStack(spacing: DesignTokens.Spacing.sm) {
                  TextField("借方/支出总额（元）", text: $row.debitText)
                    .ledgerInputFieldStyle()
                  TextField("贷方/收入总额（元）", text: $row.creditText)
                    .ledgerInputFieldStyle()
                }

                HStack(spacing: DesignTokens.Spacing.sm) {
                  TextField("对账单编号 / 文件名说明", text: $row.reference)
                    .ledgerInputFieldStyle()
                  Button("选文件填入") {
                    openReferencePicker(targetRowID: row.id, isBankRow: true)
                  }
                  .buttonStyle(LedgerSecondaryButtonStyle())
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

  // MARK: - Actions & Validation

  private func prefillSourcesFromPreview(_ detected: [MonthlySourceCoverageDTO]) {
    for src in detected {
      let alreadyExists = sourceRows.contains {
        $0.sourcePlatform == src.sourcePlatform
          && $0.sourceLayer == src.sourceLayer
          && $0.sourceAccountID == src.sourceAccountID
          && $0.currency == src.currency
      }
      if !alreadyExists {
        sourceRows.append(
          EditableSourceRow(
            sourcePlatform: src.sourcePlatform,
            sourceLayer: src.sourceLayer,
            sourceAccountID: src.sourceAccountID,
            currency: src.currency,
            countText: "\(src.control?.count ?? src.count)",
            amountText: MoneyFormatter.centsToDecimalInput(src.control?.amountCents ?? src.amountCents),
            reference: src.control?.reference ?? "\(store.selectedMonth)-\(src.sourcePlatform)"
          )
        )
      }
    }
  }

  private func prefillStatementsFromPreview(_ balances: [MonthlyBankBalanceDTO]) {
    for card in balances {
      let alreadyExists = statementRows.contains {
        $0.accountID == card.id && $0.currency == card.currency
      }
      if !alreadyExists {
        statementRows.append(
          EditableStatementRow(
            accountID: card.id,
            currency: card.currency,
            reference: card.statement?.reference ?? "\(store.selectedMonth)-\(card.name ?? card.id)",
            openingText: MoneyFormatter.centsToDecimalInput(card.statement?.openingCents ?? 0),
            closingText: MoneyFormatter.centsToDecimalInput(card.statement?.closingCents ?? card.movementCents),
            debitText: MoneyFormatter.centsToDecimalInput(card.statement?.debitCents ?? card.debitCents),
            creditText: MoneyFormatter.centsToDecimalInput(card.statement?.creditCents ?? card.creditCents)
          )
        )
      }
    }
  }

  private func parseInputs() -> ([SourceControlInputDTO], [StatementEvidenceInputDTO])? {
    var parsedSources: [SourceControlInputDTO] = []
    for (idx, row) in sourceRows.enumerated() {
      let platform = row.sourcePlatform.trimmingCharacters(in: .whitespacesAndNewlines)
      let accountID = row.sourceAccountID.trimmingCharacters(in: .whitespacesAndNewlines)
      let currency = row.currency.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
      let ref = row.reference.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !platform.isEmpty, !accountID.isEmpty, !currency.isEmpty, !ref.isEmpty else {
        validationError = "第 \(idx + 1) 条来源凭证的平台、来源账户、币种与凭证说明均不能为空。"
        return nil
      }
      guard let count = Int(row.countText.trimmingCharacters(in: .whitespacesAndNewlines)), count >= 0 else {
        validationError = "第 \(idx + 1) 条来源凭证笔数必须为非负整数。"
        return nil
      }
      guard let amountCents = try? MoneyFormatter.parseMajorToCents(row.amountText, allowNegative: false, allowZero: true), amountCents >= 0 else {
        validationError = "第 \(idx + 1) 条来源凭证金额格式无效。"
        return nil
      }
      parsedSources.append(
        SourceControlInputDTO(
          sourcePlatform: platform,
          sourceLayer: row.sourceLayer,
          sourceAccountID: accountID,
          currency: currency,
          count: count,
          amountCents: amountCents,
          reference: ref
        )
      )
    }

    var parsedStatements: [StatementEvidenceInputDTO] = []
    for (idx, row) in statementRows.enumerated() {
      let accountID = row.accountID.trimmingCharacters(in: .whitespacesAndNewlines)
      let currency = row.currency.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
      let ref = row.reference.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !accountID.isEmpty, !currency.isEmpty, !ref.isEmpty else {
        validationError = "第 \(idx + 1) 条银行卡凭证的账户、币种与凭证编号不能为空。"
        return nil
      }
      guard let opening = try? MoneyFormatter.parseMajorToCents(row.openingText, allowNegative: true, allowZero: true),
            let closing = try? MoneyFormatter.parseMajorToCents(row.closingText, allowNegative: true, allowZero: true),
            let debit = try? MoneyFormatter.parseMajorToCents(row.debitText, allowNegative: false, allowZero: true), debit >= 0,
            let credit = try? MoneyFormatter.parseMajorToCents(row.creditText, allowNegative: false, allowZero: true), credit >= 0
      else {
        validationError = "第 \(idx + 1) 条银行卡凭证的期初/期末/借贷金额格式无效。"
        return nil
      }
      parsedStatements.append(
        StatementEvidenceInputDTO(
          accountID: accountID,
          currency: currency,
          reference: ref,
          openingCents: opening,
          closingCents: closing,
          debitCents: debit,
          creditCents: credit
        )
      )
    }

    validationError = nil
    return (parsedSources, parsedStatements)
  }

  private func apply(saveDraft: Bool) async {
    guard isBoundContextValid else {
      dismiss()
      return
    }
    guard let (sources, statements) = parseInputs() else { return }

    if saveDraft {
      let ok = await store.saveEvidenceDraft(
        sources: sources,
        statements: statements,
        boundScope: boundScope,
        boundSpaceID: boundSpaceID,
        expectedMonth: boundMonth
      )
      if ok {
        appModel.showToast("月度对账凭证草稿已保存", forScope: boundScope, spaceID: boundSpaceID)
        dismiss()
      }
    } else {
      store.editableSources = sources
      store.editableStatements = statements
      store.markEvidenceEdited()
      let ok = await store.refreshPreviewWithCurrentEvidence(
        boundScope: boundScope,
        boundSpaceID: boundSpaceID
      )
      if ok {
        dismiss()
      }
    }
  }

  // MARK: - Bound File Picker & Local QuickLook

  private func openReferencePicker(targetRowID: UUID?, isBankRow: Bool) {
    guard isBoundContextValid else { return }
    boundPickerContext = BoundMonthlyReferenceContext(
      expectedScope: boundScope,
      spaceID: boundSpaceID,
      targetRowID: targetRowID,
      isBankRow: isBankRow
    )
    isReferenceImporterPresented = true
  }

  private func handleReferenceFileImport(
    _ result: Result<[URL], Error>,
    context: BoundMonthlyReferenceContext?
  ) {
    guard let context,
          context.expectedScope == boundScope,
          context.spaceID == boundSpaceID,
          isBoundContextValid
    else {
      return
    }
    guard case .success(let urls) = result, let url = urls.first else {
      return
    }
    let accessed = url.startAccessingSecurityScopedResource()
    defer {
      if accessed { url.stopAccessingSecurityScopedResource() }
    }
    do {
      let data = try BoundedFileReader.readData(at: url, maxBytes: PendingUploadAttachment.maxSizeBytes)
      let filename = url.lastPathComponent
      loadedReferenceFilename = filename

      if let rowID = context.targetRowID {
        if context.isBankRow, let idx = statementRows.firstIndex(where: { $0.id == rowID }) {
          statementRows[idx].reference = filename
        } else if !context.isBankRow, let idx = sourceRows.firstIndex(where: { $0.id == rowID }) {
          sourceRows[idx].reference = filename
        }
      }

      let quickLookStore = appModel.authStore.quickLookStore
      let sessionGen = boundScope.sessionGen
      let gen = quickLookStore.beginPreviewGenerationSynchronously()
      Task { @MainActor in
        guard isViewVisible, isBoundContextValid, quickLookStore.activePreviewGenerationSynchronously() == gen else {
          return
        }
        if let localURL = try? await quickLookStore.writePreviewFile(
          data: data,
          attachmentID: "monthly-ref-\(boundMonth)",
          filename: filename,
          sessionGen: sessionGen,
          previewGeneration: gen
        ) {
          guard isViewVisible, isBoundContextValid, quickLookStore.activePreviewGenerationSynchronously() == gen else {
            try? FileManager.default.removeItem(at: localURL)
            quickLookStore.invalidateAndClearSynchronously()
            return
          }
          quickLookURLs = [localURL]
          quickLookURL = localURL
        }
      }
    } catch {
      validationError = "无法读取本地参考文件：\(error.localizedDescription)"
    }
  }

  private func teardownLocalQuickLook() {
    quickLookURL = nil
    quickLookURLs = []
    boundPickerContext = nil
    appModel.authStore.quickLookStore.invalidateAndClearSynchronously()
  }
}
