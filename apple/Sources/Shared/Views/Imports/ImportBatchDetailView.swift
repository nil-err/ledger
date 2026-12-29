import QuickLook
import SwiftUI

public struct ImportBatchDetailView: View {
  @Bindable public var appModel: LedgerAppModel
  public let initialBatch: ImportBatchDTO

  @Environment(\.dismiss) private var dismiss

  @State private var showCommitConfirm = false
  @State private var showRollbackConfirm = false
  @State private var previewURL: URL?
  @State private var previewURLs: [URL] = []
  @State private var isLoadingOriginal = false
  @State private var isViewVisible = false

  private let boundScope: SessionScope?
  private let boundSpaceID: String?

  public init(appModel: LedgerAppModel, initialBatch: ImportBatchDTO) {
    self.appModel = appModel
    self.initialBatch = initialBatch
    self.boundScope = appModel.authStore.currentScope
    self.boundSpaceID = appModel.authStore.activeSession?.activeSpaceID ?? initialBatch.spaceID
  }

  private var store: ImportStore { appModel.importStore }
  private var authStore: AuthSessionStore { appModel.authStore }

  private var isBoundContextValid: Bool {
    guard let boundScope, let boundSpaceID else { return false }
    return authStore.isCurrentScope(boundScope)
      && authStore.activeSession?.activeSpaceID == boundSpaceID
      && initialBatch.spaceID == boundSpaceID
  }

  /// P0-1: True ONLY when this exact batch's latest detail & rows succeeded for `(boundScope, boundSpaceID)`.
  private var isCurrentBatchLoaded: Bool {
    guard isBoundContextValid, let boundScope, let boundSpaceID else { return false }
    return store.isDetailLoaded(for: initialBatch.id, scope: boundScope, spaceID: boundSpaceID)
  }

  /// P0-4: Never fall back to `initialBatch` when scope/space no longer matches!
  private var displayBatch: ImportBatchDTO? {
    guard isBoundContextValid else { return nil }
    if let live = store.selectedBatch, live.id == initialBatch.id, live.spaceID == boundSpaceID {
      return live
    }
    return initialBatch
  }

  public var body: some View {
    Group {
      if let batch = displayBatch {
        ScrollView {
          LazyVStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
            if store.detailLoadFailed, let detailErr = store.detailErrorMessage {
              LedgerBanner(
                tone: .danger,
                icon: "exclamationmark.triangle.fill",
                title: "批次详情加载失败（已禁止提交以防误操作）",
                detail: detailErr,
                actionTitle: "重试加载"
              ) {
                Task { await store.loadBatchDetail(batchID: initialBatch.id, disposition: store.dispositionFilter) }
              }
            } else if let error = store.errorMessage {
              LedgerBanner(tone: .danger, icon: "exclamationmark.triangle.fill", title: "操作提示", detail: error)
            }

            headerCard(batch)
            actionsCard(batch)
            recordsSection(batch)
          }
          .padding(DesignTokens.Spacing.lg)
          .frame(maxWidth: 960)
          .frame(maxWidth: .infinity)
        }
      } else {
        Color.clear
      }
    }
    .ledgerCanvasBackground()
    .overlay(alignment: .top) {
      LedgerTopProgressBar(isActive: store.isLoadingBatchDetail || store.isCommittingOrRollingBack)
    }
    .navigationTitle("导入批次详情")
    .inlineNavigationTitleStyle()
    .onAppear {
      isViewVisible = true
      if !isBoundContextValid {
        teardownQuickLook()
        dismiss()
      }
    }
    .task(id: initialBatch.id) {
      guard isBoundContextValid else {
        dismiss()
        return
      }
      await store.loadBatchDetail(batchID: initialBatch.id, disposition: nil)
    }
    .onChange(of: authStore.activeSession?.activeSpaceID) { _, _ in
      if !isBoundContextValid {
        teardownAndDismiss()
      }
    }
    .onChange(of: authStore.sessionGen) { _, _ in
      if !isBoundContextValid {
        teardownAndDismiss()
      }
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
      if !isBoundContextValid {
        dismiss()
      }
    }
    .onDisappear {
      isViewVisible = false
      teardownQuickLook()
    }
    .quickLookPreview($previewURL, in: previewURLs)
    .confirmationDialog(
      "本人确认正式入账？",
      isPresented: $showCommitConfirm,
      titleVisibility: .visible
    ) {
      if let batch = displayBatch, isCurrentBatchLoaded {
        Button("确认正式入账（\(batch.rowCount) 行）") {
          guard let boundScope, let boundSpaceID, isCurrentBatchLoaded else { return }
          Task {
            if let done = await store.commitBatch(
              batchID: batch.id,
              boundScope: boundScope,
              boundSpaceID: boundSpaceID
            ), done.status == .committed {
              appModel.showToast(
                "批次已确认正式入账，总览与待核对已刷新。",
                forScope: boundScope,
                spaceID: boundSpaceID
              )
            }
          }
        }
      }
      Button("取消", role: .cancel) {}
    } message: {
      if let batch = displayBatch {
        let spaceName = authStore.activeSession?.activeSpace?.name ?? "当前空间"
        Text("即将把「\(batch.filename)」（共 \(batch.rowCount) 行）正式写入「\(spaceName)」。正式入账后不可再撤销整批，边界行可在待核对中心处理。")
      }
    }
    .confirmationDialog(
      "撤销未提交草稿批？",
      isPresented: $showRollbackConfirm,
      titleVisibility: .visible
    ) {
      if let batch = displayBatch, isCurrentBatchLoaded {
        Button("撤销草稿（不可恢复）", role: .destructive) {
          guard let boundScope, let boundSpaceID, isCurrentBatchLoaded else { return }
          Task {
            if let done = await store.rollbackBatch(
              batchID: batch.id,
              boundScope: boundScope,
              boundSpaceID: boundSpaceID
            ), done.status == .rolledBack {
              appModel.showToast(
                "草稿批次已撤销并清理。",
                forScope: boundScope,
                spaceID: boundSpaceID
              )
            }
          }
        }
      }
      Button("取消", role: .cancel) {}
    } message: {
      if let batch = displayBatch {
        Text("撤销草稿「\(batch.filename)」将清空本批全部未提交解析记录与未引用原件，该操作不可恢复。")
      }
    }
  }

  private func teardownAndDismiss() {
    isViewVisible = false
    showCommitConfirm = false
    showRollbackConfirm = false
    teardownQuickLook()
    dismiss()
  }

  private func teardownQuickLook() {
    isLoadingOriginal = false
    previewURL = nil
    previewURLs = []
    store.cancelOriginalDownloadAndInvalidateQuickLook()
  }

  private func headerCard(_ batch: ImportBatchDTO) -> some View {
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

  private func actionsCard(_ batch: ImportBatchDTO) -> some View {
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
          // P0-1: Commit is strictly disabled until this exact batch's detail & rows succeeded!
          if batch.canCommit {
            Button {
              guard isCurrentBatchLoaded else { return }
              showCommitConfirm = true
            } label: {
              Label("本人确认正式入账", systemImage: "checkmark.seal.fill")
            }
            .buttonStyle(LedgerPrimaryButtonStyle())
            .disabled(!isCurrentBatchLoaded || store.isCommittingOrRollingBack)
          }

          if batch.canRollback {
            Button(role: .destructive) {
              guard isCurrentBatchLoaded else { return }
              showRollbackConfirm = true
            } label: {
              Label("撤销草稿", systemImage: "arrow.uturn.backward")
            }
            .buttonStyle(LedgerPrimaryButtonStyle(isDestructive: true))
            .disabled(!isCurrentBatchLoaded || store.isCommittingOrRollingBack)
          }

          if batch.hasOriginalFile {
            Button {
              guard let boundScope, let boundSpaceID, isViewVisible, isBoundContextValid else { return }
              Task {
                isLoadingOriginal = true
                defer { isLoadingOriginal = false }
                let url = await store.prepareOriginalQuickLookURL(
                  for: batch,
                  boundScope: boundScope,
                  boundSpaceID: boundSpaceID,
                  isCallerActive: { [self] in
                    isViewVisible && isBoundContextValid && !authStore.shouldObscureContent
                  }
                )
                guard let url, isViewVisible, isBoundContextValid, !authStore.shouldObscureContent else {
                  return
                }
                previewURLs = [url]
                previewURL = url
              }
            } label: {
              if isLoadingOriginal {
                ProgressView().controlSize(.small)
              } else {
                Label("预览原件", systemImage: "eye")
              }
            }
            .buttonStyle(LedgerSecondaryButtonStyle())
            .disabled(isLoadingOriginal || !isCurrentBatchLoaded)
          }
        }
      }
    }
  }

  private func recordsSection(_ batch: ImportBatchDTO) -> some View {
    LedgerCard(padding: 0) {
      VStack(alignment: .leading, spacing: 0) {
        HStack {
          Text(isCurrentBatchLoaded ? "批次账单行（共 \(store.recordsTotalCount) 条）" : "批次账单行")
            .font(LedgerFont.sectionTitle)
            .monospacedDigit()
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          Picker("状态筛选", selection: Binding(
            get: { store.dispositionFilter },
            set: { next in
              guard isBoundContextValid else { return }
              Task { await store.loadBatchDetail(batchID: batch.id, disposition: next) }
            }
          )) {
            Text("全部状态").tag(ImportRecordDisposition?.none)
            ForEach(ImportRecordDisposition.allCases) { d in
              Text(d.label).tag(ImportRecordDisposition?.some(d))
            }
          }
          .labelsHidden()
          .disabled(store.isLoadingBatchDetail)
        }
        .padding(DesignTokens.Spacing.md)

        Divider().overlay(DesignTokens.borderSubtle)

        if store.isLoadingBatchDetail {
          VStack(spacing: DesignTokens.Spacing.sm) {
            LedgerSkeletonBlock(height: 52)
            LedgerSkeletonBlock(height: 52)
          }
          .padding(DesignTokens.Spacing.md)
        } else if !isCurrentBatchLoaded {
          VStack(spacing: DesignTokens.Spacing.sm) {
            Text(store.detailLoadFailed ? "未能加载当前批次的明细记录，请重试后再核对提交。" : "正在等待批次明细加载…")
              .font(LedgerFont.secondary)
              .foregroundStyle(DesignTokens.textTertiary)
            if store.detailLoadFailed {
              Button("重试加载明细") {
                Task { await store.loadBatchDetail(batchID: batch.id, disposition: store.dispositionFilter) }
              }
              .buttonStyle(LedgerSecondaryButtonStyle())
            }
          }
          .frame(maxWidth: .infinity)
          .padding(.vertical, DesignTokens.Spacing.xl)
        } else if store.selectedBatchRecords.isEmpty {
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
