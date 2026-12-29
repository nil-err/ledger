import SwiftUI
import UniformTypeIdentifiers

public struct ImportsView: View {
  @Bindable public var appModel: LedgerAppModel

  @State private var isFileImporterPresented = false
  @State private var boundImportContext: BoundStatementImportContext?
  @State private var isDropTargeted = false
  @State private var localNotice: String?

  public init(appModel: LedgerAppModel) {
    self.appModel = appModel
  }

  private var store: ImportStore { appModel.importStore }
  private var authStore: AuthSessionStore { appModel.authStore }
  private var currentSpaceID: String { authStore.activeSession?.activeSpace?.id ?? "" }

  public static let supportedContentTypes: [UTType] = {
    var types: [UTType] = [.commaSeparatedText, .zip]
    if let xlsx = UTType(filenameExtension: "xlsx") {
      types.append(xlsx)
    }
    return types
  }()

  public var body: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
        if let err = store.errorMessage ?? localNotice {
          LedgerBanner(tone: .danger, icon: "exclamationmark.triangle.fill", title: "账单导入提示", detail: err)
        }

        uploadEntryCard
        batchHistorySection
      }
      .padding(DesignTokens.Spacing.lg)
      .frame(maxWidth: 1020)
      .frame(maxWidth: .infinity)
    }
    .ledgerCanvasBackground()
    .overlay(alignment: .top) {
      LedgerTopProgressBar(isActive: store.isLoadingList || store.isUploadingDraft || store.isCommittingOrRollingBack)
    }
    .navigationTitle("账单导入")
    .inlineNavigationTitleStyle()
    .refreshable {
      await store.loadList()
    }
    .task(id: currentSpaceID) {
      if appModel.overviewStore.dictionaries.accounts.isEmpty {
        await appModel.overviewStore.loadDictionariesIfNeeded()
      }
      await store.loadList()
    }
    .onChange(of: authStore.shouldObscureContent) { _, obscured in
      if obscured {
        isFileImporterPresented = false
        boundImportContext = nil
      }
    }
    .onChange(of: appModel.modalResetGeneration) { _, _ in
      isFileImporterPresented = false
      boundImportContext = nil
    }
    .fileImporter(
      isPresented: $isFileImporterPresented,
      allowedContentTypes: Self.supportedContentTypes,
      allowsMultipleSelection: false
    ) { result in
      // Hard rule: validate explicitly bound context captured BEFORE presenting picker; NEVER fall back to currentScope!
      let context = boundImportContext
      boundImportContext = nil
      handleFileSelection(result, context: context)
    }
  }

  private var uploadEntryCard: some View {
    LedgerCard(topAccent: DesignTokens.brand) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        HStack(alignment: .top) {
          VStack(alignment: .leading, spacing: 4) {
            Text("本机离线解密与账单导入")
              .font(LedgerFont.sectionTitle)
              .foregroundStyle(DesignTokens.textPrimary)
            Text("支持微信 XLSX、支付宝 CSV、银行 CSV 与单文件加密 ZIP（最大 32 MiB）。解密在设备本机离线完成，密码仅存于内存、解析完毕即清空，绝不上传服务端或落盘。")
              .font(LedgerFont.secondary)
              .foregroundStyle(DesignTokens.textSecondary)
          }
          Spacer()
        }

        HStack(spacing: DesignTokens.Spacing.sm) {
          Button {
            guard let context = store.makeCurrentImportContext() else { return }
            localNotice = nil
            boundImportContext = context
            isFileImporterPresented = true
          } label: {
            Label("选择账单文件", systemImage: "doc.badge.plus")
          }
          .buttonStyle(LedgerPrimaryButtonStyle())

          Text("也支持「用其他应用打开 → Ledger」")
            .font(LedgerFont.meta)
            .foregroundStyle(DesignTokens.textTertiary)
        }

        #if os(macOS)
        RoundedRectangle(cornerRadius: DesignTokens.Radius.banner, style: .continuous)
          .strokeBorder(
            isDropTargeted ? DesignTokens.brand : DesignTokens.borderStrong,
            style: StrokeStyle(lineWidth: 1.5, dash: [6, 4])
          )
          .background(
            (isDropTargeted ? DesignTokens.brandSoft : DesignTokens.bgSubtle),
            in: RoundedRectangle(cornerRadius: DesignTokens.Radius.banner, style: .continuous)
          )
          .frame(height: 68)
          .overlay(
            HStack(spacing: DesignTokens.Spacing.sm) {
              Image(systemName: "tray.and.arrow.down")
                .font(.title3)
                .foregroundStyle(isDropTargeted ? DesignTokens.brand : DesignTokens.textSecondary)
              Text("将 .zip / .xlsx / .csv 账单文件直接拖拽到此处离线解析")
                .font(LedgerFont.secondary.weight(.medium))
                .foregroundStyle(isDropTargeted ? DesignTokens.brand : DesignTokens.textSecondary)
            }
          )
          .dropDestination(for: URL.self) { urls, _ in
            guard let first = urls.first else { return false }
            return appModel.handleIncomingStatementURL(first)
          } isTargeted: { targeted in
            isDropTargeted = targeted
          }
        #endif
      }
    }
  }

  private var batchHistorySection: some View {
    LedgerCard(padding: 0) {
      VStack(alignment: .leading, spacing: 0) {
        HStack {
          Text("导入批次历史")
            .font(LedgerFont.sectionTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          Text("共 \(store.batches.count) 批")
            .font(LedgerFont.monoMeta)
            .foregroundStyle(DesignTokens.textTertiary)
        }
        .padding(DesignTokens.Spacing.md)

        Divider().overlay(DesignTokens.borderSubtle)

        if store.batches.isEmpty {
          ContentUnavailableView {
            Label("暂无导入批次", systemImage: "tray")
          } description: {
            Text("选择或拖入微信、支付宝或银行账单文件后，草稿将展示在此处待你本人核对并确认正式入账。")
          }
          .padding(.vertical, DesignTokens.Spacing.xxl)
        } else {
          ForEach(Array(store.batches.enumerated()), id: \.element.id) { index, batch in
            NavigationLink {
              ImportBatchDetailView(appModel: appModel, initialBatch: batch)
            } label: {
              batchRow(batch)
            }
            .buttonStyle(.plain)

            if index < store.batches.count - 1 {
              Divider().overlay(DesignTokens.borderSubtle).padding(.leading, DesignTokens.Spacing.md)
            }
          }
        }
      }
    }
  }

  private func batchRow(_ batch: ImportBatchDTO) -> some View {
    HStack(alignment: .center, spacing: DesignTokens.Spacing.md) {
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: DesignTokens.Spacing.sm) {
          Text(batch.filename)
            .font(LedgerFont.rowTitle)
            .foregroundStyle(DesignTokens.textPrimary)
            .lineLimit(1)
            .truncationMode(.middle)
          LedgerBadge(batch.status.label, tone: badgeTone(for: batch.status))
        }

        HStack(spacing: DesignTokens.Spacing.sm) {
          Text(batch.platformDisplayLabel)
            .font(LedgerFont.meta.weight(.medium))
            .foregroundStyle(DesignTokens.textSecondary)
          Text("· 共 \(batch.rowCount) 行")
            .font(LedgerFont.monoMeta)
            .foregroundStyle(DesignTokens.textSecondary)
          if batch.needsReviewCount > 0 {
            Text("· 待核 \(batch.needsReviewCount)")
              .font(LedgerFont.monoMeta)
              .foregroundStyle(DesignTokens.warning)
          }
          if batch.conflictCount > 0 {
            Text("· 冲突 \(batch.conflictCount)")
              .font(LedgerFont.monoMeta)
              .foregroundStyle(DesignTokens.danger)
          }
        }
      }

      Spacer()

      if batch.canCommit {
        LedgerBadge("待确认入账", tone: .brand)
      }

      Image(systemName: "chevron.right")
        .font(.caption.weight(.semibold))
        .foregroundStyle(DesignTokens.textTertiary)
    }
    .padding(.horizontal, DesignTokens.Spacing.md)
    .padding(.vertical, 12)
    .contentShape(Rectangle())
  }

  private func badgeTone(for status: ImportBatchStatus) -> LedgerBadgeTone {
    switch status {
    case .committed: return .success
    case .draft, .committing: return .warning
    case .rollingBack, .rolledBack: return .neutral
    }
  }

  private func handleFileSelection(_ result: Result<[URL], Error>, context: BoundStatementImportContext?) {
    guard let context, context.isValid(in: authStore) else {
      return
    }
    guard case .success(let urls) = result, let url = urls.first else {
      return
    }
    let accessed = url.startAccessingSecurityScopedResource()
    defer { if accessed { url.stopAccessingSecurityScopedResource() } }
    do {
      let data = try BoundedFileReader.readData(at: url, maxBytes: IncomingStatementFile.maxSizeBytes)
      let file = IncomingStatementFile(filename: url.lastPathComponent, data: data, receivedAt: authStore.clock())
      if store.acceptIncomingFile(file, context: context) {
        appModel.isStatementUploadPresented = true
      } else {
        localNotice = store.errorMessage
      }
    } catch {
      localNotice = "读取账单文件失败：\(error.localizedDescription)"
    }
  }
}
