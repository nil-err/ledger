import SwiftUI

/// Explicit unsubmitted Outbox queue strictly isolated to the current `(originHash, userId)`.
/// Supports manual retry using original `idempotency_key`, discard, and clear human-reconciliation
/// guidance when a draft reaches `unknown_after_7d` or `needs_attention`.
public struct OutboxQueueView: View {
  @Bindable public var appModel: LedgerAppModel
  @Environment(\.dismiss) private var dismiss

  @State private var pendingDiscardDraft: OutboxDraft?
  @State private var feedbackMessage: String?
  @State private var unpersistedCommitted: (draft: OutboxDraft, message: String)?

  public init(appModel: LedgerAppModel) {
    self.appModel = appModel
  }

  private var coordinator: OutboxCoordinator { appModel.outboxCoordinator }

  public var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
          LedgerBanner(
            tone: .info,
            icon: "externaldrive.badge.checkmark",
            title: "离线草稿分区隔离保护",
            detail: "所有未提交草稿持久化于 Application Support 并按（服务器, 账号）隔离，确认前绝不计入正式总览。需由本人手动点击重试，使用原幂等键提交。"
          )

          if let storageError = coordinator.storageErrorMessage, !storageError.isEmpty {
            LedgerBanner(
              tone: .danger,
              icon: "externaldrive.badge.exclamationmark",
              title: "本地草稿文件读取受阻（已保留原件并禁止覆盖）",
              detail: storageError
            )
          }

          // Final polish #4: Surface partition-scoped in-memory server-confirmed drafts awaiting local persistence
          // even if disk read failed, so user can recover without ever double-POSTing Stage 1!
          ForEach(coordinator.unpersistedCommittedDraftsForCurrentPartition) { committedDraft in
            LedgerBanner(
              tone: .warning,
              icon: "checkmark.seal.fill",
              title: "服务端已入账，仅本地记录/附件待补保存",
              detail: "「\(committedDraft.payload.displayTitle)」已入账（ID：\(committedDraft.confirmedRecord?.resourceID ?? "-")，原幂等键已冻结）。点击重试仅执行本地落盘与附件补传，绝不重复记账。",
              actionTitle: "重试本地保存"
            ) {
              Task {
                let outcome = await coordinator.retryLocalPersistenceAndAttachments(for: committedDraft)
                handleRetryOutcome(outcome)
              }
            }
          }

          if let unpersisted = unpersistedCommitted,
             !coordinator.hasUnpersistedServerCommit(for: unpersisted.draft.id) {
            LedgerBanner(
              tone: .warning,
              icon: "checkmark.seal.fill",
              title: "服务端已入账，仅本地记录/附件待补保存",
              detail: "账目 ID：\(unpersisted.draft.confirmedRecord?.resourceID ?? "-")，原幂等键已冻结。\(unpersisted.message)",
              actionTitle: "重试本地保存"
            ) {
              Task {
                let outcome = await coordinator.retryLocalPersistenceAndAttachments(for: unpersisted.draft)
                handleRetryOutcome(outcome)
              }
            }
          }

          if let feedbackMessage, !feedbackMessage.isEmpty {
            LedgerBanner(tone: .warning, icon: "info.circle", title: "操作结果", detail: feedbackMessage)
          }

          if coordinator.unfinishedDrafts.isEmpty && coordinator.unpersistedCommittedDraftsForCurrentPartition.isEmpty {
            ContentUnavailableView {
              Label("暂无未提交草稿", systemImage: "checkmark.circle")
            } description: {
              Text("所有随手记账都已确认入账。")
            }
            .padding(.vertical, 48)
          } else {
            ForEach(coordinator.unfinishedDrafts) { draft in
              draftCard(draft)
            }
          }
        }
        .padding(DesignTokens.Spacing.lg)
      }
      .ledgerCanvasBackground()
      .navigationTitle("未提交草稿队列")
      .inlineNavigationTitleStyle()
      .toolbar {
        ToolbarItem(placement: PlatformToolbarRole.cancellation.placement) {
          Button("关闭") { dismiss() }
        }
      }
      .task {
        await coordinator.reloadCurrentPartition()
      }
      .confirmationDialog(
        "确认丢弃此本地草稿？",
        isPresented: Binding(
          get: { pendingDiscardDraft != nil },
          set: { if !$0 { pendingDiscardDraft = nil } }
        ),
        titleVisibility: .visible
      ) {
        if let target = pendingDiscardDraft {
          Button("丢弃草稿「\(target.payload.displayTitle)」", role: .destructive) {
            Task {
              await coordinator.discardDraft(id: target.id)
              pendingDiscardDraft = nil
            }
          }
        }
        Button("取消", role: .cancel) {
          pendingDiscardDraft = nil
        }
      } message: {
        if let target = pendingDiscardDraft {
          Text("将从本机删除「\(target.payload.displayTitle)」（\(MoneyFormatter.format(target.payload.amountCents, currency: target.payload.currency))）及暂存小票，不可撤销。")
        }
      }
    }
    #if os(macOS)
    .frame(minWidth: 500, idealWidth: 560, minHeight: 460)
    #else
    .presentationDetents([.large])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }

  private func draftCard(_ draft: OutboxDraft) -> some View {
    let badgeTone: LedgerBadgeTone = {
      switch draft.status {
      case .pending: return .warning
      case .submitting: return .info
      case .confirmed: return .success
      case .unknownAfter7d, .needsAttention: return .danger
      }
    }()

    return LedgerCard(topAccent: draft.status == .unknownAfter7d || draft.status == .needsAttention ? DesignTokens.danger : DesignTokens.warning) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.sm) {
        HStack(alignment: .top) {
          VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: DesignTokens.Spacing.sm) {
              LedgerBadge(draft.payload.kind.label, tone: .brand)
              LedgerBadge(draft.status.label, tone: badgeTone)
              if draft.confirmedRecord != nil {
                LedgerBadge("账目已确认 · 待补小票", tone: .success)
              }
            }
            Text(draft.payload.displayTitle)
              .font(LedgerFont.rowTitle)
              .foregroundStyle(DesignTokens.textPrimary)
          }
          Spacer()
          Text(MoneyFormatter.format(draft.payload.amountCents, currency: draft.payload.currency))
            .font(LedgerFont.rowAmount)
            .foregroundStyle(DesignTokens.textPrimary)
        }

        HStack(spacing: DesignTokens.Spacing.sm) {
          Text("空间：\(draft.spaceName)")
          if let date = draft.payload.displayDate {
            Text("· 日期 \(date)")
          }
          if draft.pendingAttachmentCount > 0 {
            Text("· 待传小票 \(draft.pendingAttachmentCount) 张")
          }
        }
        .font(LedgerFont.monoMeta)
        .foregroundStyle(DesignTokens.textSecondary)

        Text("创建于 \(SpaceDateHelper.formatShortDateTime(draft.createdAt)) · 幂等键 \(draft.idempotencyKey.prefix(16))…")
          .font(LedgerFont.monoCode)
          .foregroundStyle(DesignTokens.textTertiary)

        if let errorMsg = draft.lastErrorMessage, !errorMsg.isEmpty {
          Text(errorMsg)
            .font(LedgerFont.secondary)
            .foregroundStyle(draft.status == .unknownAfter7d || draft.status == .needsAttention ? DesignTokens.danger : DesignTokens.warning)
            .padding(DesignTokens.Spacing.sm)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
              (draft.status == .unknownAfter7d || draft.status == .needsAttention ? DesignTokens.dangerSoft : DesignTokens.warningSoft),
              in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous)
            )
        }

        HStack(spacing: DesignTokens.Spacing.sm) {
          if draft.status == .unknownAfter7d {
            Text("已停止队列 · 请人工核对账本后再决定丢弃或重新记账")
              .font(LedgerFont.meta.weight(.semibold))
              .foregroundStyle(DesignTokens.danger)
          } else {
            Button {
              Task { await retry(draft) }
            } label: {
              HStack(spacing: 6) {
                if coordinator.submittingDraftID == draft.id {
                  ProgressView().controlSize(.small).tint(DesignTokens.textOnFill)
                }
                Text(
                  (draft.confirmedRecord != nil || coordinator.hasUnpersistedServerCommit(for: draft.id))
                    ? "仅重试本地保存与补传小票"
                    : "使用原幂等键重试"
                )
              }
            }
            .buttonStyle(LedgerPrimaryButtonStyle())
            .disabled(coordinator.submittingDraftID != nil)
          }

          Spacer()

          Button("丢弃", role: .destructive) {
            pendingDiscardDraft = draft
          }
          .buttonStyle(LedgerSecondaryButtonStyle())
          .disabled(coordinator.submittingDraftID == draft.id)
        }
        .padding(.top, 4)
      }
    }
  }

  private func retry(_ draft: OutboxDraft) async {
    feedbackMessage = nil
    let outcome = await coordinator.submitDraft(id: draft.id)
    handleRetryOutcome(outcome)
  }

  private func handleRetryOutcome(_ outcome: QuickRecordSubmitOutcome) {
    switch outcome {
    case .confirmed(_, let replayed):
      unpersistedCommitted = nil
      let msg = replayed ? "服务端幂等命中已有记录，已自动核清。" : "草稿已正式入账。"
      feedbackMessage = msg
      appModel.showToast(msg)
    case .savedOffline:
      feedbackMessage = "当前仍无法连接服务端，草稿继续安全保留。"
    case .recordConfirmedAttachmentsPartial(_, let failed):
      unpersistedCommitted = nil
      feedbackMessage = "账单已入账，仍有 \(failed) 张小票上传失败，请稍后补传。"
    case .committedLocallyUnpersisted(let committed, _, let message):
      unpersistedCommitted = (committed, message)
      feedbackMessage = "服务端已入账（ID：\(committed.confirmedRecord?.resourceID ?? "-")），仅本地状态/附件待补保存：\(message)"
    case .stoppedUnknownAfter7d(let updated):
      feedbackMessage = updated.lastErrorMessage
    case .needsAttention(_, let message):
      feedbackMessage = message
    case .storageError(let message):
      feedbackMessage = message
    case .sessionInvalidated:
      dismiss()
    }
  }
}
