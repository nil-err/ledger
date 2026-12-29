import QuickLook
import SwiftUI

public struct ImportBatchDetailView: View {
  @Bindable public var appModel: LedgerAppModel
  public let initialBatch: ImportBatchDTO

  @State private var showCommitConfirm = false
  @State private var showRollbackConfirm = false
  @State private var previewURL: URL?
  @State private var previewURLs: [URL] = []
  @State private var isLoadingOriginal = false

  private let boundScope: SessionScope?
  private let boundSpaceID: String?

  public init(appModel: LedgerAppModel, initialBatch: ImportBatchDTO) {
    self.appModel = appModel
    self.initialBatch = initialBatch
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID
  }

  private var store: ImportStore { appModel.importStore }
  private var authStore: AuthSessionStore { appModel.authStore }
  private var batch: ImportBatchDTO {
    if let live = store.selectedBatch, live.id == initialBatch.id {
      return live
    }
    return initialBatch
  }

  public var body: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
        if let error = store.errorMessage {
          LedgerBanner(tone: .danger, icon: "exclamationmark.triangle.fill", title: "操作提示", detail: error)
        }

        headerCard
        actionsCard
        recordsSection
      }
      .padding(DesignTokens.Spacing.lg)
      .frame(maxWidth: 960)
      .frame(maxWidth: .infinity)
    }
    .ledgerCanvasBackground()
    .overlay(alignment: .top) {
      LedgerTopProgressBar(isActive: store.isLoadingBatchDetail || store.isCommittingOrRollingBack)
    }
    .navigationTitle("导入批次详情")
    .inlineNavigationTitleStyle()
    .task(id: initialBatch.id) {
      await store.loadBatchDetail(batchID: initialBatch.id, disposition: nil)
    }
    .onChange(of: authStore.shouldObscureContent) { _, obscured in
      if obscured {
        showCommitConfirm = false
        showRollbackConfirm = false
        teardownQuickLook()
      }
    }
    .onChange(of: appModel.modalResetGeneration) { _, _ in
      showCommitConfirm = false
      showRollbackConfirm = false
      teardownQuickLook()
    }
    .onDisappear {
      teardownQuickLook()
    }
    .quickLookPreview($previewURL, in: previewURLs)
    .confirmationDialog(
      "本人确认正式入账？",
      isPresented: $showCommitConfirm,
      titleVisibility: .visible
    ) {
      Button("确认正式入账（\(batch.rowCount) 行）") {
        guard let boundScope, let boundSpaceID else { return }
        Task {
          if let done = await store.commitBatch(
            batchID: batch.id,
            boundScope: boundScope,
            boundSpaceID: boundSpaceID
          ), done.status == .committed {
            appModel.showToast("批次已确认正式入账，总览与待核对已刷新。")
          }
        }
      }
      Button("取消", role: .cancel) {}
    } message: {
      let spaceName = authStore.activeSession?.activeSpace?.name ?? "当前空间"
      Text("即将把「\(batch.filename)」（共 \(batch.rowCount) 行）正式写入「\(spaceName)」。正式入账后不可再撤销整批，边界行可在待核对中心处理。")
    }
    .confirmationDialog(
      "撤销未提交草稿批？",
      isPresented: $showRollbackConfirm,
      titleVisibility: .visible
    ) {
      Button("撤销草稿（不可恢复）", role: .destructive) {
        guard let boundScope, let boundSpaceID else { return }
        Task {
          if let done = await store.rollbackBatch(
            batchID: batch.id,
            boundScope: boundScope,
            boundSpaceID: boundSpaceID
          ), done.status == .rolledBack {
            appModel.showToast("草稿批次已撤销并清理。")
          }
        }
      }
      Button("取消", role: .cancel) {}
    } message: {
      Text("撤销草稿「\(batch.filename)」将清空本批全部未提交解析记录与未引用原件，该操作不可恢复。")
    }
  }

  private func teardownQuickLook() {
    previewURL = nil
    previewURLs = []
    QuickLookTempStore.clearAllSynchronously(baseDirectory: authStore.quickLookStore.baseDirectory)
  }

  private var headerCard: some View {
    LedgerCard(topAccent: batch.status == .committed ? DesignTokens.success : DesignTokens.warning) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        HStack(alignment: .top) {
          VStack(alignment: .leading, spacing: 4) {
            Text(batch.filename)
              .font(LedgerFont.sectionTitle)
              .foregroundStyle(DesignTokens.textPrimary)
              .textSelection(.enabled)
            Text("平台：\(batch.platformDisplayLabel) · 版本 v\(batch.version)")
              .font(LedgerFont.monoMeta)
              .foregroundStyle(DesignTokens.textSecondary)
          }
          Spacer()
          LedgerBadge(batch.status.label, tone: batch.status == .committed ? .success : (batch.status == .rolledBack ? .neutral : .warning))
        }

        LazyVGrid(
          columns: [GridItem(.flexible()), GridItem(.flexible()), GridItem(.flexible()), GridItem(.flexible())],
          spacing: DesignTokens.Spacing.sm
        ) {
          miniStat("总行数", "\(batch.rowCount)")
          miniStat("已处理", "\(batch.processedCount)")
          miniStat("待核对", "\(batch.needsReviewCount)")
          miniStat("冲突", "\(batch.conflictCount)")
        }

        if let sha = batch.sourceFileSha256 {
          Text("原件 SHA-256：\(sha)")
            .font(LedgerFont.monoCode)
            .foregroundStyle(DesignTokens.textTertiary)
            .lineLimit(1)
            .truncationMode(.middle)
            .textSelection(.enabled)
        }
      }
    }
  }

  private var actionsCard: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        if batch.isIncompleteUpload {
          LedgerBanner(
            tone: .warning,
            icon: "exclamationmark.circle",
            title: "草稿分片上传未完成",
            detail: "请使用原文件和相同映射重新上传以续传缺失分片，再执行确认正式入账。"
          )
        }

        if let progress = store.commitProgress {
          VStack(alignment: .leading, spacing: 4) {
            ProgressView(value: Double(progress.processed), total: Double(max(1, progress.total)))
              .tint(DesignTokens.brandFill)
            Text("正在提交：\(progress.processed) / \(progress.total) 行…")
              .font(LedgerFont.monoMeta)
              .foregroundStyle(DesignTokens.brand)
          }
        }

        HStack(spacing: DesignTokens.Spacing.sm) {
          if batch.canCommit {
            Button {
              showCommitConfirm = true
            } label: {
              Label("本人确认正式入账", systemImage: "checkmark.seal.fill")
            }
            .buttonStyle(LedgerPrimaryButtonStyle())
            .disabled(store.isCommittingOrRollingBack)
          }

          if batch.canRollback {
            Button(role: .destructive) {
              showRollbackConfirm = true
            } label: {
              Label("撤销草稿", systemImage: "arrow.uturn.backward")
            }
            .buttonStyle(LedgerPrimaryButtonStyle(isDestructive: true))
            .disabled(store.isCommittingOrRollingBack)
          }

          if batch.hasOriginalFile {
            Button {
              guard let boundScope, let boundSpaceID else { return }
              Task {
                isLoadingOriginal = true
                defer { isLoadingOriginal = false }
                if let url = await store.prepareOriginalQuickLookURL(
                  for: batch,
                  boundScope: boundScope,
                  boundSpaceID: boundSpaceID
                ) {
                  previewURLs = [url]
                  previewURL = url
                }
              }
            } label: {
              if isLoadingOriginal {
                ProgressView().controlSize(.small)
              } else {
                Label("预览原件", systemImage: "eye")
              }
            }
            .buttonStyle(LedgerSecondaryButtonStyle())
            .disabled(isLoadingOriginal)
          }
        }
      }
    }
  }

  private var recordsSection: some View {
    LedgerCard(padding: 0) {
      VStack(alignment: .leading, spacing: 0) {
        HStack {
          Text("批次账单行（共 \(store.recordsTotalCount) 条）")
            .font(LedgerFont.sectionTitle)
            .monospacedDigit()
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          Picker("状态筛选", selection: Binding(
            get: { store.dispositionFilter },
            set: { next in
              Task { await store.loadBatchDetail(batchID: batch.id, disposition: next) }
            }
          )) {
            Text("全部状态").tag(ImportRecordDisposition?.none)
            ForEach(ImportRecordDisposition.allCases) { d in
              Text(d.label).tag(ImportRecordDisposition?.some(d))
            }
          }
          .labelsHidden()
        }
        .padding(DesignTokens.Spacing.md)

        Divider().overlay(DesignTokens.borderSubtle)

        if store.selectedBatchRecords.isEmpty {
          Text("当前筛选条件下暂无账单行。")
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textTertiary)
            .frame(maxWidth: .infinity)
            .padding(.vertical, DesignTokens.Spacing.xl)
        } else {
          ForEach(Array(store.selectedBatchRecords.enumerated()), id: \.element.id) { index, row in
            HStack {
              VStack(alignment: .leading, spacing: 3) {
                Text(row.counterpartyName ?? "未命名商户")
                  .font(LedgerFont.rowTitle)
                  .foregroundStyle(DesignTokens.textPrimary)
                HStack(spacing: 6) {
                  Text(row.occurredOn)
                    .font(LedgerFont.monoMeta)
                    .foregroundStyle(DesignTokens.textSecondary)
                  LedgerBadge(row.disposition.label, tone: row.disposition == .conflict ? .danger : (row.disposition == .ignored ? .neutral : .brand))
                  if let reason = row.dispositionReason, !reason.isEmpty {
                    Text(reason)
                      .font(LedgerFont.meta)
                      .foregroundStyle(DesignTokens.textTertiary)
                      .lineLimit(1)
                  }
                }
              }
              Spacer()
              Text(MoneyFormatter.format(row.amountCents, currency: row.currency))
                .font(LedgerFont.rowAmount)
                .foregroundStyle(DesignTokens.textPrimary)
            }
            .padding(.horizontal, DesignTokens.Spacing.md)
            .padding(.vertical, 10)

            if index < store.selectedBatchRecords.count - 1 {
              Divider().overlay(DesignTokens.borderSubtle).padding(.leading, DesignTokens.Spacing.md)
            }
          }
        }
      }
    }
  }

  private func miniStat(_ label: String, _ value: String) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(label)
        .font(LedgerFont.meta)
        .foregroundStyle(DesignTokens.textTertiary)
      Text(value)
        .font(LedgerFont.rowAmount)
        .foregroundStyle(DesignTokens.textPrimary)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(DesignTokens.Spacing.sm)
    .background(DesignTokens.bgSubtle, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous))
  }
}
