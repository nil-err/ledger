import SwiftUI

/// Multi-step offline statement decryption, preview, mapping, and draft upload wizard.
/// Security invariants:
/// - Passwords reside ONLY in ephemeral local `@State var passwords = StatementPasswordBuffer()`.
/// - `wipePasswords()` executes immediately upon parse completion, cancel, `.background`, lock, space switch, and `onDisappear`.
/// - Uploads draft ONLY (`POST /batches` + `PUT /original` + `POST /chunks`), NEVER auto-commits; user must explicitly confirm commit in `ImportBatchDetailView`.
public struct StatementUploadSheet: View {
  @Bindable public var appModel: LedgerAppModel
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.openURL) private var openURL

  @State private var inputKind: StatementInputKind = .wallet
  @State private var passwords = StatementPasswordBuffer()
  @State private var showZipPasswordField = false
  @State private var showXlsxPasswordField = false

  @State private var isParsing = false
  @State private var parseError: String?
  @State private var inspectResult: StatementInspectResult?
  @State private var inspectBoundFileID: UUID?
  @State private var inspectBoundFileSHA256: String?
  @State private var builtDraft: StatementDraftBuildResult?
  @State private var builtDraftBoundFileID: UUID?
  @State private var builtDraftBoundFileSHA256: String?
  @State private var uploadedBatch: ImportBatchDTO?

  // Wallet mapping form fields
  @State private var sourceAccountAlias: String = ""
  @State private var selectedChannelID: String = ""
  @State private var methodAccountMap: [String: String] = [:]
  @State private var beneficiaryMap: [String: String] = [:]
  @State private var heldDecisions: [String: String] = [:]
  @State private var autoSaveMapping: Bool = true
  @State private var selectedProfileID: String = ""

  // Bank CSV saved profile selection
  @State private var selectedBankProfileID: String = ""

  private let boundScope: SessionScope?
  private let boundSpaceID: String?
  private let boundOrigin: String?

  public init(appModel: LedgerAppModel) {
    self.appModel = appModel
    let incomingCtx = appModel.importStore.pendingIncomingContext
    self.boundScope = incomingCtx?.expectedScope ?? appModel.authStore.currentScope
    self.boundSpaceID = incomingCtx?.spaceID ?? appModel.authStore.activeSession?.activeSpaceID
    self.boundOrigin = appModel.authStore.activeSession?.origin
  }

  private var store: ImportStore { appModel.importStore }
  private var dicts: SpaceDictionariesSnapshot { appModel.overviewStore.dictionaries }
  private var cnyFundingAccounts: [AccountDTO] {
    dicts.fundingAccounts.filter { $0.currency == "CNY" }
  }
  private var isBoundStillValid: Bool {
    guard let boundScope, let boundSpaceID else { return false }
    return appModel.authStore.isCurrentScope(boundScope)
      && appModel.authStore.activeSession?.activeSpaceID == boundSpaceID
  }

  public var body: some View {
    NavigationStack {
      Group {
        if let uploadedBatch {
          ImportBatchDetailView(appModel: appModel, initialBatch: uploadedBatch)
        } else {
          wizardScrollBody
        }
      }
      .navigationTitle(uploadedBatch == nil ? "离线解析与上传草稿" : "核对并确认正式入账")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("关闭") {
            wipePasswords()
            store.clearPendingIncomingFile()
            dismiss()
          }
        }
      }
      .task {
        if dicts.accounts.isEmpty {
          await appModel.overviewStore.loadDictionariesIfNeeded()
        }
        if store.mappingProfiles.isEmpty {
          await store.loadList()
        }
        if let file = store.pendingIncomingFile {
          if file.fileExtension == "csv" && file.filename.lowercased().contains("bank") {
            inputKind = .bank
          }
          await runOfflineInspect()
        }
      }
      .onChange(of: store.pendingIncomingFile?.id) { _, _ in
        handleIncomingFileReplaced()
      }
      .onChange(of: store.incomingFileGeneration) { _, _ in
        if store.pendingIncomingFile?.id != inspectBoundFileID
            || store.pendingIncomingFile?.sha256 != inspectBoundFileSHA256 {
          handleIncomingFileReplaced()
        }
      }
      .onChange(of: scenePhase) { _, phase in
        // Hard bottom line: wipe in-memory passwords immediately when entering `.background`!
        if phase == .background {
          resetTransientParsedState()
        }
      }
      .onChange(of: appModel.authStore.shouldObscureContent) { _, obscured in
        if obscured {
          resetTransientParsedState()
          dismiss()
        }
      }
      .onChange(of: appModel.modalResetGeneration) { _, _ in
        resetTransientParsedState()
        dismiss()
      }
      .onDisappear {
        resetTransientParsedState()
        store.clearPendingIncomingFile()
      }
    }
    #if os(macOS)
    .frame(minWidth: 560, idealWidth: 620, minHeight: 580)
    #else
    .presentationDetents([.large])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }

  private func wipePasswords() {
    passwords.wipe()
  }

  /// Synchronously wipes passwords, parsed preview, `prepared_wallet`, built draft, and error state (R2 P0).
  private func resetTransientParsedState() {
    wipePasswords()
    inspectResult = nil
    inspectBoundFileID = nil
    inspectBoundFileSHA256 = nil
    builtDraft = nil
    builtDraftBoundFileID = nil
    builtDraftBoundFileSHA256 = nil
    parseError = nil
    showZipPasswordField = false
    showXlsxPasswordField = false
  }

  private func handleIncomingFileReplaced() {
    resetTransientParsedState()
    uploadedBatch = nil
    methodAccountMap = [:]
    beneficiaryMap = [:]
    heldDecisions = [:]
    guard let file = store.pendingIncomingFile, isBoundStillValid else { return }
    if file.fileExtension == "csv" && file.filename.lowercased().contains("bank") {
      inputKind = .bank
    } else {
      inputKind = .wallet
    }
    Task { await runOfflineInspect() }
  }

  private var wizardScrollBody: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
        if let file = store.pendingIncomingFile {
          fileHeaderCard(file)
          passwordSectionIfNeeded

          if let parseError {
            LedgerBanner(tone: .danger, icon: "exclamationmark.triangle.fill", title: "解析提示", detail: parseError)
          }

          if let storeErr = store.errorMessage {
            LedgerBanner(tone: .danger, icon: "exclamationmark.triangle.fill", title: "上传提示", detail: storeErr)
          }

          if isParsing {
            LedgerCard {
              HStack(spacing: DesignTokens.Spacing.md) {
                ProgressView()
                Text("正在使用本机离线引擎解密与解析账单…")
                  .font(LedgerFont.secondary)
                  .foregroundStyle(DesignTokens.textSecondary)
              }
            }
          } else if let inspectResult {
            inspectSummaryCard(inspectResult)
            if inspectResult.kind == "wallet" {
              walletMappingCard(inspectResult)
            } else {
              bankMappingCard(inspectResult)
            }
            if let builtDraft {
              draftPreviewCard(builtDraft)
            }
          }
        } else {
          ContentUnavailableView {
            Label("未选择账单文件", systemImage: "doc.questionmark")
          } description: {
            Text("请关闭后从账单导入页选择或拖入 .csv / .xlsx / .zip 账单文件。")
          }
        }
      }
      .padding(DesignTokens.Spacing.lg)
    }
    .ledgerCanvasBackground()
  }

  private func fileHeaderCard(_ file: IncomingStatementFile) -> some View {
    LedgerCard(topAccent: DesignTokens.brand) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        HStack {
          Image(systemName: "doc.zipper")
            .foregroundStyle(DesignTokens.brand)
          Text(file.filename)
            .font(LedgerFont.rowTitle)
            .foregroundStyle(DesignTokens.textPrimary)
            .lineLimit(1)
            .truncationMode(.middle)
          Spacer()
          Text(file.formattedSize)
            .font(LedgerFont.monoMeta)
            .foregroundStyle(DesignTokens.textTertiary)
        }

        Picker("账单类型", selection: $inputKind) {
          ForEach(StatementInputKind.allCases) { kind in
            Text(kind.label).tag(kind)
          }
        }
        .pickerStyle(.segmented)
        .onChange(of: inputKind) { _, _ in
          inspectResult = nil
          builtDraft = nil
          parseError = nil
          Task { await runOfflineInspect() }
        }
      }
    }
  }

  @ViewBuilder
  private var passwordSectionIfNeeded: some View {
    if showZipPasswordField || showXlsxPasswordField {
      LedgerCard(topAccent: DesignTokens.warning) {
        VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
          Label("文件受密码保护（仅在内存离线解密）", systemImage: "lock.shield")
            .font(LedgerFont.sectionTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Text("密码仅暂存于当前内存状态，解析完成后立即清零，绝不写入钥匙串、缓存、日志或发送至服务端。")
            .font(LedgerFont.meta)
            .foregroundStyle(DesignTokens.textSecondary)

          if showZipPasswordField {
            SecureField("输入 ZIP 压缩包密码", text: $passwords.zipPassword)
              .textFieldStyle(.plain)
              .ledgerInputFieldStyle()
          }
          if showXlsxPasswordField {
            SecureField("输入微信 XLSX 工作簿密码", text: $passwords.xlsxPassword)
              .textFieldStyle(.plain)
              .ledgerInputFieldStyle()
          }

          Button("离线解密并解析") {
            Task { await runOfflineInspect() }
          }
          .buttonStyle(LedgerPrimaryButtonStyle())
          .disabled(isParsing)
        }
      }
    }
  }

  private func inspectSummaryCard(_ result: StatementInspectResult) -> some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        HStack {
          Text(result.platformDisplayLabel)
            .font(LedgerFont.sectionTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          if !result.periodFirst.isEmpty {
            LedgerBadge("\(result.periodFirst) ~ \(result.periodLast)", tone: .brand, monospaced: true)
          }
        }

        LazyVGrid(
          columns: [GridItem(.flexible()), GridItem(.flexible()), GridItem(.flexible())],
          spacing: DesignTokens.Spacing.sm
        ) {
          statPill("总行数", "\(result.totalCount)", tone: .brand)
          statPill("可直接入账", "\(result.readyCount)", tone: .success)
          statPill("待核/边界", "\(result.missingAccountCount + result.heldCount)", tone: (result.missingAccountCount + result.heldCount) > 0 ? .warning : .neutral)
        }

        if result.truncatedFooterLines > 0 {
          Text("已自动忽略账单末尾 \(result.truncatedFooterLines) 行汇总/说明行。")
            .font(LedgerFont.meta)
            .foregroundStyle(DesignTokens.textTertiary)
        }

        if !result.errors.isEmpty {
          LedgerBanner(
            tone: .danger,
            icon: "xmark.octagon.fill",
            title: "发现 \(result.errors.count) 行格式异常",
            detail: result.errors.prefix(3).map { "第 \($0.line) 行：\($0.reason)" }.joined(separator: "；")
          )
        }

        if !result.sampleRows.isEmpty {
          DisclosureGroup("抽样预览（前 \(min(10, result.sampleRows.count)) 行）") {
            VStack(spacing: DesignTokens.Spacing.xs) {
              ForEach(result.sampleRows.prefix(10)) { row in
                HStack {
                  VStack(alignment: .leading, spacing: 2) {
                    Text(row.subject)
                      .font(LedgerFont.secondary.weight(.medium))
                      .foregroundStyle(DesignTokens.textPrimary)
                      .lineLimit(1)
                    Text("第 \(row.line) 行 · \(row.occurredOn) · \(row.direction)")
                      .font(LedgerFont.monoMeta)
                      .foregroundStyle(DesignTokens.textTertiary)
                  }
                  Spacer()
                  if let amt = row.amountCents {
                    Text(MoneyFormatter.format(amt, currency: row.currency.isEmpty ? "CNY" : row.currency))
                      .font(LedgerFont.monoMeta.weight(.semibold))
                      .foregroundStyle(DesignTokens.textPrimary)
                  }
                }
                .padding(.vertical, 4)
              }
            }
            .padding(.top, DesignTokens.Spacing.sm)
          }
          .font(LedgerFont.secondary.weight(.medium))
          .foregroundStyle(DesignTokens.textSecondary)
        }
      }
    }
  }

  private func walletMappingCard(_ result: StatementInspectResult) -> some View {
    let platformProfiles = store.mappingProfiles.filter { $0.sourcePlatform == result.platform }
    return LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        Text("账户与渠道映射（CNY）")
          .font(LedgerFont.sectionTitle)
          .foregroundStyle(DesignTokens.textPrimary)

        if !platformProfiles.isEmpty {
          Picker("套用已保存映射", selection: $selectedProfileID) {
            Text("手动填写").tag("")
            ForEach(platformProfiles) { profile in
              Text("已保存：\(profile.sourceAccountID)").tag(profile.id)
            }
          }
          .onChange(of: selectedProfileID) { _, nextID in
            if let matched = platformProfiles.first(where: { $0.id == nextID }) {
              applyWalletProfile(matched, methodKeys: result.methodKeys, beneficiaryKeys: result.beneficiaryKeys)
            }
          }
        }

        VStack(alignment: .leading, spacing: 4) {
          Text("来源账户别名（跨月沿用，如「日常微信」）")
            .font(LedgerFont.meta)
            .foregroundStyle(DesignTokens.textSecondary)
          TextField("例如：日常支付宝 / 日常微信", text: $sourceAccountAlias)
            .textFieldStyle(.plain)
            .ledgerInputFieldStyle()
        }

        if !dicts.paymentChannels.isEmpty {
          Picker("支付渠道", selection: $selectedChannelID) {
            Text("暂不指定").tag("")
            ForEach(dicts.paymentChannels) { ch in
              Text(ch.name).tag(ch.id)
            }
          }
        }

        ForEach(result.methodKeys, id: \.self) { methodKey in
          HStack {
            Text("支付方式 · \(methodKey)")
              .font(LedgerFont.secondary)
              .foregroundStyle(DesignTokens.textPrimary)
              .lineLimit(1)
            Spacer()
            Picker(methodKey, selection: Binding(
              get: { methodAccountMap[methodKey] ?? "" },
              set: { methodAccountMap[methodKey] = $0; builtDraft = nil }
            )) {
              Text("稍后待核").tag("")
              ForEach(cnyFundingAccounts) { acct in
                Text(acct.name).tag(acct.id)
              }
            }
            .labelsHidden()
          }
        }

        if !result.heldRows.isEmpty {
          VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
            HStack {
              Text("边界流水（\(result.heldRows.count) 行，默认入库待核不阻塞）")
                .font(LedgerFont.secondary.weight(.semibold))
                .foregroundStyle(DesignTokens.warning)
              Spacer()
              Button("一键忽略全部") {
                for row in result.heldRows {
                  heldDecisions[row.rowKey] = "neutral"
                }
                builtDraft = nil
              }
              .font(LedgerFont.meta.weight(.semibold))
              .foregroundStyle(DesignTokens.brand)
              .buttonStyle(.plain)
            }

            ForEach(result.heldRows.prefix(6)) { row in
              HStack {
                VStack(alignment: .leading, spacing: 2) {
                  Text("第 \(row.line) 行 · \(row.subject)")
                    .font(LedgerFont.meta)
                    .foregroundStyle(DesignTokens.textPrimary)
                    .lineLimit(1)
                  Text("\(row.time) · \(MoneyFormatter.format(row.amountCents, currency: "CNY"))")
                    .font(LedgerFont.monoMeta)
                    .foregroundStyle(DesignTokens.textTertiary)
                }
                Spacer()
                Picker("处理", selection: Binding(
                  get: { heldDecisions[row.rowKey] ?? "" },
                  set: { heldDecisions[row.rowKey] = $0; builtDraft = nil }
                )) {
                  Text("入库待核").tag("")
                  Text("忽略此行").tag("neutral")
                  Text("记为支出").tag("expense")
                  Text("记为收入").tag("income")
                }
                .labelsHidden()
              }
            }
          }
          .padding(DesignTokens.Spacing.sm)
          .background(DesignTokens.warningSoft, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous))
        }

        Toggle("保存此映射方案供下次自动套用", isOn: $autoSaveMapping)
          .font(LedgerFont.secondary)
          .tint(DesignTokens.brandFill)

        Button {
          Task { await generateWalletDraft() }
        } label: {
          HStack(spacing: DesignTokens.Spacing.sm) {
            if isParsing {
              ProgressView().controlSize(.small).tint(DesignTokens.textOnFill)
            }
            Text("离线生成草稿预览")
          }
          .frame(maxWidth: .infinity)
        }
        .buttonStyle(LedgerPrimaryButtonStyle())
        .disabled(sourceAccountAlias.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isParsing)
      }
    }
  }

  private func bankMappingCard(_ result: StatementInspectResult) -> some View {
    let bankProfiles = store.mappingProfiles.filter {
      $0.sourcePlatform != "wechat" && $0.sourcePlatform != "alipay"
    }
    return LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        Text("银行 CSV 映射模板")
          .font(LedgerFont.sectionTitle)
          .foregroundStyle(DesignTokens.textPrimary)

        if bankProfiles.isEmpty {
          LedgerBanner(
            tone: .info,
            icon: "safari",
            title: "该空间尚未配置银行 CSV 列映射模板",
            detail: "首次导入全新银行 CSV 格式请先在网页端配置一次并保存模板，之后每月可直接在 Apple 客户端一键复用。",
            actionTitle: "打开网页端"
          ) {
            if let origin = boundOrigin, let url = URL(string: origin) {
              openURL(url)
            }
          }
        } else {
          Picker("选择已保存银行模板", selection: $selectedBankProfileID) {
            Text("请选择模板").tag("")
            ForEach(bankProfiles) { p in
              Text("\(p.sourcePlatform) · \(p.sourceAccountID)").tag(p.id)
            }
          }
          Button("应用模板并生成离线草稿") {
            guard let profile = bankProfiles.first(where: { $0.id == selectedBankProfileID }) else { return }
            Task { await generateBankDraft(profile: profile) }
          }
          .buttonStyle(LedgerPrimaryButtonStyle())
          .disabled(selectedBankProfileID.isEmpty || isParsing)
        }
      }
    }
  }

  private func draftPreviewCard(_ draft: StatementDraftBuildResult) -> some View {
    LedgerCard(topAccent: DesignTokens.success) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        Text("离线草稿已就绪")
          .font(LedgerFont.sectionTitle)
          .foregroundStyle(DesignTokens.textPrimary)

        if let plan = draft.plan {
          Text("共 \(plan.rowCount) 行 · 拆分为 \(plan.chunkCount) 个分片 · SHA-256 \(draft.fileSha256.prefix(12))…")
            .font(LedgerFont.monoMeta)
            .foregroundStyle(DesignTokens.textSecondary)

          Text("下一步将上传加密原件与草稿分片到服务端（此时不会计入正式账本），随后由你在批次详情页本人点击确认正式入账。")
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textSecondary)

          if let progress = store.uploadProgressMessage {
            HStack(spacing: DesignTokens.Spacing.sm) {
              ProgressView().controlSize(.small)
              Text(progress)
                .font(LedgerFont.meta)
                .foregroundStyle(DesignTokens.brand)
            }
          }

          Button {
            Task { await uploadDraft(plan: plan, platform: draft.platform) }
          } label: {
            HStack(spacing: DesignTokens.Spacing.sm) {
              if store.isUploadingDraft {
                ProgressView().controlSize(.small).tint(DesignTokens.textOnFill)
              }
              Text("上传草稿批并进入核对")
            }
            .frame(maxWidth: .infinity)
          }
          .buttonStyle(LedgerPrimaryButtonStyle())
          .disabled(store.isUploadingDraft)
        } else {
          LedgerBanner(
            tone: .danger,
            icon: "exclamationmark.triangle",
            title: "存在阻断性解析错误，无法上传草稿",
            detail: draft.errors.first.map { "第 \($0.line) 行：\($0.reason)" } ?? "请检查文件格式与映射设置。"
          )
        }
      }
    }
  }

  private func statPill(_ title: String, _ value: String, tone: LedgerBadgeTone) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(title)
        .font(LedgerFont.meta)
        .foregroundStyle(DesignTokens.textTertiary)
      Text(value)
        .font(LedgerFont.metricAmount)
        .foregroundStyle(tone.foreground)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(DesignTokens.Spacing.sm)
    .background(tone.background, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous))
  }

  // MARK: - Actions

  /// P1-1: Unconditionally wipes in-memory passwords immediately on BOTH success and failure.
  /// Subsequent draft generation reuses the passwordless `inspectResult.preparedWallet` intermediate records.
  private func runOfflineInspect() async {
    guard isBoundStillValid, let file = store.pendingIncomingFile else {
      wipePasswords()
      return
    }
    let targetFileID = file.id
    let targetFileSHA256 = file.sha256
    isParsing = true
    parseError = nil
    builtDraft = nil
    builtDraftBoundFileID = nil
    builtDraftBoundFileSHA256 = nil
    let zipPass = passwords.zipPassword
    let xlsxPass = passwords.xlsxPassword
    // Clear UI `@State` passwords immediately before entering async engine so plaintext never lingers in memory.
    wipePasswords()
    defer {
      isParsing = false
      wipePasswords()
    }

    do {
      let result = try await store.engine.inspectFile(
        filename: file.filename,
        data: file.data,
        kind: inputKind,
        zipPassword: zipPass.isEmpty ? nil : zipPass,
        xlsxPassword: xlsxPass.isEmpty ? nil : xlsxPass
      )
      guard isBoundStillValid,
            store.pendingIncomingFile?.id == targetFileID,
            store.pendingIncomingFile?.sha256 == targetFileSHA256
      else {
        return
      }
      inspectResult = result
      inspectBoundFileID = targetFileID
      inspectBoundFileSHA256 = targetFileSHA256
      showZipPasswordField = false
      showXlsxPasswordField = false
      if result.kind == "wallet" {
        seedWalletDefaults(for: result)
      }
    } catch let err as StatementEngineError {
      guard store.pendingIncomingFile?.id == targetFileID else { return }
      if err.requiresZipPassword {
        showZipPasswordField = true
      }
      if err.requiresXlsxPassword {
        showXlsxPasswordField = true
        if file.filename.lowercased().hasSuffix(".zip") {
          showZipPasswordField = true
        }
      }
      parseError = err.localizedDescription
    } catch {
      guard store.pendingIncomingFile?.id == targetFileID else { return }
      parseError = error.localizedDescription
    }
  }

  private func seedWalletDefaults(for result: StatementInspectResult) {
    let platformProfiles = store.mappingProfiles
      .filter { $0.sourcePlatform == result.platform }
      .sorted { $0.updatedAt > $1.updatedAt }
    if let latest = platformProfiles.first {
      selectedProfileID = latest.id
      applyWalletProfile(latest, methodKeys: result.methodKeys, beneficiaryKeys: result.beneficiaryKeys)
    } else {
      if sourceAccountAlias.isEmpty {
        sourceAccountAlias = result.platform == "wechat" ? "日常微信" : "日常支付宝"
      }
      if selectedChannelID.isEmpty {
        let keyword = result.platform == "wechat" ? "微信" : "支付宝"
        selectedChannelID = dicts.paymentChannels.first(where: { $0.name.contains(keyword) })?.id ?? ""
      }
    }
  }

  private func applyWalletProfile(
    _ profile: ImportMappingProfileDTO,
    methodKeys: [String],
    beneficiaryKeys: [String]
  ) {
    sourceAccountAlias = profile.sourceAccountID
    let activeChannelIDs = Set(dicts.paymentChannels.map(\.id))
    let activeCnyFundingIDs = Set(cnyFundingAccounts.map(\.id))
    let activeBeneficiaryIDs = Set(dicts.beneficiaries.map(\.id))

    if let ch = profile.walletMapping?.channelAccountID, activeChannelIDs.contains(ch) {
      selectedChannelID = ch
    } else {
      selectedChannelID = ""
    }
    var nextMethods: [String: String] = [:]
    for key in methodKeys {
      if let mapped = profile.walletMapping?.accounts?[key], activeCnyFundingIDs.contains(mapped) {
        nextMethods[key] = mapped
      }
    }
    methodAccountMap = nextMethods
    var nextBens: [String: String] = [:]
    for key in beneficiaryKeys {
      if let mapped = profile.walletMapping?.beneficiaries?[key], activeBeneficiaryIDs.contains(mapped) {
        nextBens[key] = mapped
      }
    }
    beneficiaryMap = nextBens
  }

  private func generateWalletDraft() async {
    guard isBoundStillValid,
          let boundOrigin,
          let boundSpaceID,
          let file = store.pendingIncomingFile
    else {
      wipePasswords()
      dismiss()
      return
    }
    // R2 P0: Strictly verify inspect result & `preparedWallet` match `(file.id, file.sha256)` BEFORE reusing!
    guard inspectBoundFileID == file.id,
          inspectBoundFileSHA256 == file.sha256,
          let prepared = inspectResult?.preparedWallet,
          prepared.sourceFileSHA256 == file.sha256
    else {
      resetTransientParsedState()
      parseError = "账单文件已变更，请重新解析当前文件后再生成草稿。"
      return
    }

    let targetFileID = file.id
    let targetFileSHA256 = file.sha256
    let cleanAlias = sourceAccountAlias.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanAccounts = methodAccountMap.filter { !$0.value.isEmpty }
    let cleanBens = beneficiaryMap.filter { !$0.value.isEmpty }
    let cleanDecisions = heldDecisions.filter { !$0.value.isEmpty }
    let mappingInput = WalletMappingInput(
      sourceAccountID: cleanAlias,
      channelAccountID: selectedChannelID.isEmpty ? nil : selectedChannelID,
      accounts: cleanAccounts,
      beneficiaries: cleanBens,
      decisions: cleanDecisions
    )

    isParsing = true
    parseError = nil
    // P1-1: Never retains or reads passwords during draft generation — reuses verified passwordless `preparedWallet`!
    wipePasswords()
    defer { isParsing = false }

    do {
      let result = try await store.engine.buildWalletDraftPlan(
        filename: file.filename,
        data: file.data,
        origin: boundOrigin,
        spaceID: boundSpaceID,
        mapping: mappingInput,
        preparedWallet: prepared
      )
      guard isBoundStillValid,
            store.pendingIncomingFile?.id == targetFileID,
            store.pendingIncomingFile?.sha256 == targetFileSHA256,
            result.fileSha256 == targetFileSHA256
      else {
        return
      }
      builtDraft = result
      builtDraftBoundFileID = targetFileID
      builtDraftBoundFileSHA256 = targetFileSHA256
    } catch let err as StatementEngineError {
      guard store.pendingIncomingFile?.id == targetFileID else { return }
      if err.requiresZipPassword { showZipPasswordField = true }
      if err.requiresXlsxPassword { showXlsxPasswordField = true }
      parseError = err.localizedDescription
    } catch {
      guard store.pendingIncomingFile?.id == targetFileID else { return }
      parseError = error.localizedDescription
    }
  }

  private func generateBankDraft(profile: ImportMappingProfileDTO) async {
    guard isBoundStillValid,
          let boundOrigin,
          let file = store.pendingIncomingFile
    else {
      wipePasswords()
      dismiss()
      return
    }
    let targetFileID = file.id
    let targetFileSHA256 = file.sha256
    isParsing = true
    parseError = nil
    wipePasswords()
    defer { isParsing = false }

    do {
      let result = try await store.engine.buildBankDraftPlan(
        filename: file.filename,
        data: file.data,
        origin: boundOrigin,
        mappingJSON: profile.rawMappingJSON
      )
      guard isBoundStillValid,
            store.pendingIncomingFile?.id == targetFileID,
            store.pendingIncomingFile?.sha256 == targetFileSHA256,
            result.fileSha256 == targetFileSHA256
      else {
        return
      }
      builtDraft = result
      builtDraftBoundFileID = targetFileID
      builtDraftBoundFileSHA256 = targetFileSHA256
    } catch let err as StatementEngineError {
      guard store.pendingIncomingFile?.id == targetFileID else { return }
      if err.requiresZipPassword { showZipPasswordField = true }
      if err.requiresXlsxPassword { showXlsxPasswordField = true }
      parseError = err.localizedDescription
    } catch {
      guard store.pendingIncomingFile?.id == targetFileID else { return }
      parseError = error.localizedDescription
    }
  }

  private func uploadDraft(plan: StatementDraftPlanDTO, platform: String) async {
    guard isBoundStillValid,
          let boundScope,
          let boundSpaceID,
          let file = store.pendingIncomingFile
    else {
      wipePasswords()
      dismiss()
      return
    }
    // R2 P0: Strictly verify draft plan & file bytes share identical `(fileID, sha256)` right before upload!
    guard builtDraftBoundFileID == file.id,
          builtDraftBoundFileSHA256 == file.sha256,
          builtDraft?.fileSha256 == file.sha256
    else {
      resetTransientParsedState()
      parseError = "账单文件已变更，草稿与当前文件哈希不一致，请重新解析后再上传。"
      return
    }
    wipePasswords()

    let saveMapping: (platform: String, sourceAccountID: String, config: WalletMappingConfigPayload)? = {
      guard inputKind == .wallet, autoSaveMapping else { return nil }
      let alias = sourceAccountAlias.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !alias.isEmpty else { return nil }
      let cfg = WalletMappingConfigPayload(
        kind: "wallet",
        channelAccountID: selectedChannelID.isEmpty ? nil : selectedChannelID,
        accounts: methodAccountMap.filter { !$0.value.isEmpty },
        beneficiaries: beneficiaryMap.filter { !$0.value.isEmpty }
      )
      return (platform, alias, cfg)
    }()

    if let created = await store.uploadDraftPlan(
      plan: plan,
      originalData: file.data,
      saveWalletMapping: saveMapping,
      boundScope: boundScope,
      boundSpaceID: boundSpaceID
    ) {
      appModel.showToast(
        "草稿批次已上传，请核对后点击确认正式入账。",
        forScope: boundScope,
        spaceID: boundSpaceID
      )
      uploadedBatch = created
    }
  }
}
