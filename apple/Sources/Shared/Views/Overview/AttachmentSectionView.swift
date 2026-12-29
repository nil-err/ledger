import PhotosUI
import QuickLook
import SwiftUI
import UniformTypeIdentifiers

/// Reusable Attachment list + upload + QuickLook preview section (`GET/POST/DELETE /api/web/files`).
/// Hardened invariants:
/// - P0-1: Freezes `SessionScope` and target BEFORE opening photo/file/camera pickers or async reading,
///   cancels tasks on switch/logout/disappear, and re-verifies frozen scope right before network upload.
/// - P1-7: Advances preview generation and cancels download tasks synchronously on disappear/switch,
///   preventing late downloads from recreating wiped temporary preview files.
public struct AttachmentSectionView: View {
  public let authStore: AuthSessionStore
  public let spaceID: String
  public let targetType: AttachmentTargetType
  public let targetID: String
  public let sectionTitle: String

  @State private var attachments: [AttachmentDTO] = []
  @State private var isLoading = false
  @State private var isUploading = false
  @State private var errorMessage: String?
  @State private var previewURL: URL?
  @State private var previewURLs: [URL] = []
  @State private var downloadingID: String?
  @State private var selectedPhotoItem: PhotosPickerItem?
  @State private var isPhotoPickerPresented = false
  @State private var isFileImporterPresented = false
  @State private var isCameraPresented = false
  @State private var pendingDeleteAttachment: AttachmentDTO?

  // P0-1 + P1-7 + R2 P1-6: Explicit pre-bound picker context (NEVER falls back to currentScope) + cancellable tasks
  @State private var boundPickerContext: BoundAttachmentPickerContext?
  @State private var activeUploadTask: Task<Void, Never>?
  @State private var activeDownloadTask: Task<Void, Never>?

  public init(
    authStore: AuthSessionStore,
    spaceID: String,
    targetType: AttachmentTargetType,
    targetID: String,
    sectionTitle: String = "小票与发票附件"
  ) {
    self.authStore = authStore
    self.spaceID = spaceID
    self.targetType = targetType
    self.targetID = targetID
    self.sectionTitle = sectionTitle
  }

  public var body: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        HStack {
          Text(sectionTitle)
            .font(LedgerFont.sectionTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          if isLoading || isUploading {
            ProgressView().controlSize(.small)
          }
          uploadMenu
        }

        if let errorMessage, !errorMessage.isEmpty {
          LedgerBanner(tone: .danger, icon: "exclamationmark.triangle", title: "附件操作提示", detail: errorMessage)
        }

        if attachments.isEmpty && !isLoading {
          Text("暂无附件，支持拍照、相册选图或 PDF（单文件 ≤ 20 MiB）。")
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textTertiary)
            .padding(.vertical, DesignTokens.Spacing.xs)
        } else {
          VStack(spacing: DesignTokens.Spacing.sm) {
            ForEach(attachments) { file in
              HStack(spacing: DesignTokens.Spacing.md) {
                Image(systemName: file.symbolName)
                  .font(.title3)
                  .foregroundStyle(DesignTokens.brand)
                  .frame(width: 28)

                VStack(alignment: .leading, spacing: 2) {
                  Text(file.filename)
                    .font(LedgerFont.rowTitle)
                    .foregroundStyle(DesignTokens.textPrimary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                  Text("\(file.formattedSize) · \(file.mimeType)")
                    .font(LedgerFont.monoMeta)
                    .foregroundStyle(DesignTokens.textTertiary)
                }

                Spacer()

                if downloadingID == file.id {
                  ProgressView().controlSize(.small)
                } else {
                  Button {
                    startQuickLookDownload(for: file)
                  } label: {
                    Image(systemName: "eye")
                      .font(.subheadline)
                      .foregroundStyle(DesignTokens.brand)
                      .frame(minWidth: 36, minHeight: 36)
                  }
                  .buttonStyle(.plain)
                  .accessibilityLabel("预览 \(file.filename)")
                }

                Button(role: .destructive) {
                  pendingDeleteAttachment = file
                } label: {
                  Image(systemName: "trash")
                    .font(.subheadline)
                    .foregroundStyle(DesignTokens.danger)
                    .frame(minWidth: 36, minHeight: 36)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("删除 \(file.filename)")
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
    .task(id: targetID) {
      await loadAttachments()
    }
    .onChange(of: targetID) { _, _ in
      teardownInFlightTasksAndPreviews()
    }
    .onChange(of: authStore.sessionGen) { _, _ in
      teardownInFlightTasksAndPreviews()
    }
    .onChange(of: authStore.activeSession?.activeSpaceID) { _, _ in
      // R2 P1-2: Space switch or `/me` membership removal immediately closes QuickLook & wipes temp files.
      teardownInFlightTasksAndPreviews()
    }
    .onChange(of: authStore.shouldObscureContent) { _, obscured in
      // R2 P1-3: Privacy mask / biometric lock immediately closes & wipes QuickLook and dismisses pickers!
      if obscured {
        teardownInFlightTasksAndPreviews()
        isPhotoPickerPresented = false
        isFileImporterPresented = false
        isCameraPresented = false
        pendingDeleteAttachment = nil
      }
    }
    .onDisappear {
      teardownInFlightTasksAndPreviews()
    }
    .quickLookPreview($previewURL, in: previewURLs)
    .photosPicker(
      isPresented: $isPhotoPickerPresented,
      selection: $selectedPhotoItem,
      matching: .images
    )
    .fileImporter(
      isPresented: $isFileImporterPresented,
      allowedContentTypes: [.image, .pdf],
      allowsMultipleSelection: false
    ) { result in
      // R2 P1-6: Validate explicitly bound context — NEVER fall back to currentScope!
      let context = boundPickerContext
      boundPickerContext = nil
      handleFileImport(result, context: context)
    }
    .onChange(of: selectedPhotoItem) { _, newItem in
      guard let newItem else { return }
      let context = boundPickerContext
      boundPickerContext = nil
      // R2 P1-6: Hard rule — if explicit pre-bound context is missing, scope changed, or target mismatched,
      // silently discard with ZERO network requests! Never fall back to `authStore.currentScope`.
      guard let context,
            context.isValid(
              in: authStore,
              currentSpaceID: spaceID,
              currentTargetType: targetType,
              currentTargetID: targetID
            )
      else {
        selectedPhotoItem = nil
        return
      }
      activeUploadTask?.cancel()
      activeUploadTask = authStore.trackTask {
        await handlePhotoSelection(newItem, context: context)
        selectedPhotoItem = nil
      }
    }
    #if os(iOS)
    .sheet(isPresented: $isCameraPresented) {
      IOSCameraPicker { captured in
        let context = boundPickerContext
        boundPickerContext = nil
        isCameraPresented = false
        guard let captured,
              let context,
              context.isValid(
                in: authStore,
                currentSpaceID: spaceID,
                currentTargetType: targetType,
                currentTargetID: targetID
              )
        else {
          return
        }
        startScopedUpload(captured, context: context)
      }
      .ledgerPrivacyProtected(authStore: authStore)
    }
    #endif
    .confirmationDialog(
      "确认删除附件？",
      isPresented: Binding(
        get: { pendingDeleteAttachment != nil },
        set: { if !$0 { pendingDeleteAttachment = nil } }
      ),
      titleVisibility: .visible
    ) {
      if let target = pendingDeleteAttachment {
        Button("永久删除「\(target.filename)」", role: .destructive) {
          Task { await delete(target) }
        }
      }
      Button("取消", role: .cancel) {
        pendingDeleteAttachment = nil
      }
    } message: {
      if let target = pendingDeleteAttachment {
        Text("删除附件「\(target.filename)」不可撤销，但不会影响原账目金额。")
      }
    }
  }

  private func makeCurrentPickerContext() -> BoundAttachmentPickerContext? {
    guard let scope = authStore.currentScope, !authStore.shouldObscureContent else { return nil }
    return BoundAttachmentPickerContext(
      expectedScope: scope,
      spaceID: spaceID,
      targetType: targetType,
      targetID: targetID
    )
  }

  private var uploadMenu: some View {
    HStack(spacing: DesignTokens.Spacing.sm) {
      #if os(iOS)
      if IOSCameraPicker.isCameraAvailable {
        Button {
          guard let context = makeCurrentPickerContext() else { return }
          boundPickerContext = context
          isCameraPresented = true
        } label: {
          Label("拍照", systemImage: "camera")
            .font(LedgerFont.meta.weight(.semibold))
        }
        .buttonStyle(LedgerSecondaryButtonStyle())
      }
      #endif

      // R2 P1-6: Explicit button action binds `expectedScope` + target BEFORE presenting `.photosPicker`
      // (replaces unreliable `simultaneousGesture` + fallback to currentScope).
      Button {
        guard let context = makeCurrentPickerContext() else { return }
        boundPickerContext = context
        isPhotoPickerPresented = true
      } label: {
        Label("相册", systemImage: "photo")
          .font(LedgerFont.meta.weight(.semibold))
      }
      .buttonStyle(LedgerSecondaryButtonStyle())

      Button {
        guard let context = makeCurrentPickerContext() else { return }
        boundPickerContext = context
        isFileImporterPresented = true
      } label: {
        Label("文件", systemImage: "doc.badge.plus")
          .font(LedgerFont.meta.weight(.semibold))
      }
      .buttonStyle(LedgerSecondaryButtonStyle())
    }
  }

  /// P1-7 & P0-1 & R2 P1-3: Synchronously cancels in-flight downloads/uploads, invalidates preview generation,
  /// clears bound picker context, and wipes QuickLook temporary files so late completions can never recreate temp files.
  private func teardownInFlightTasksAndPreviews() {
    activeDownloadTask?.cancel()
    activeDownloadTask = nil
    activeUploadTask?.cancel()
    activeUploadTask = nil
    boundPickerContext = nil
    downloadingID = nil
    previewURL = nil
    previewURLs = []
    let currentGen = authStore.activeSession?.sessionGen
    QuickLookTempStore.clearAllSynchronously(baseDirectory: authStore.quickLookStore.baseDirectory)
    Task {
      if let currentGen {
        await authStore.quickLookStore.clearSession(sessionGen: currentGen)
      } else {
        await authStore.quickLookStore.clearAll()
      }
    }
  }

  private func loadAttachments() async {
    guard let frozenScope = authStore.currentScope else { return }
    let creds: LedgerAPIClient.RequestCredentials
    do {
      creds = try await authStore.resolveActiveCredentials(forFrozenScope: frozenScope)
    } catch {
      return
    }
    isLoading = true
    errorMessage = nil
    defer { isLoading = false }
    do {
      let list = try await authStore.api.listAttachments(
        spaceID: spaceID,
        targetType: targetType,
        targetID: targetID,
        credentials: creds
      )
      guard authStore.isCurrentScope(frozenScope) else { return }
      attachments = list
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds, error: error)
      } else if authStore.isCurrentScope(frozenScope) {
        errorMessage = error.localizedDescription
      }
    } catch {
      if authStore.isCurrentScope(frozenScope) {
        errorMessage = error.localizedDescription
      }
    }
  }

  /// P1-7 + R2 P1-3: Tracks download task and binds a monotonic preview generation token.
  private func startQuickLookDownload(for file: AttachmentDTO) {
    guard let frozenScope = authStore.currentScope, !authStore.shouldObscureContent else { return }
    activeDownloadTask?.cancel()
    activeDownloadTask = authStore.trackTask {
      await openQuickLook(for: file, frozenScope: frozenScope)
    }
  }

  private func openQuickLook(for file: AttachmentDTO, frozenScope: SessionScope) async {
    downloadingID = file.id
    errorMessage = nil
    defer {
      if downloadingID == file.id {
        downloadingID = nil
      }
    }

    let previewGen = await authStore.quickLookStore.beginPreviewGeneration()
    let creds: LedgerAPIClient.RequestCredentials
    do {
      creds = try await authStore.resolveActiveCredentials(forFrozenScope: frozenScope)
    } catch {
      return
    }
    guard !Task.isCancelled, authStore.isCurrentScope(frozenScope) else { return }

    do {
      let bytes = try await authStore.api.downloadAttachmentContent(fileID: file.id, credentials: creds)
      guard !Task.isCancelled, authStore.isCurrentScope(frozenScope) else { return }
      // P1-7: Store rejects write if `previewGen` was invalidated on disappear/switch!
      let tempURL = try await authStore.quickLookStore.writePreviewFile(
        data: bytes,
        attachmentID: file.id,
        filename: file.filename,
        sessionGen: frozenScope.sessionGen,
        previewGeneration: previewGen
      )
      guard !Task.isCancelled, authStore.isCurrentScope(frozenScope), !authStore.shouldObscureContent else {
        await authStore.quickLookStore.clearSession(sessionGen: frozenScope.sessionGen)
        return
      }
      previewURLs = [tempURL]
      previewURL = tempURL
    } catch QuickLookTempStoreError.stalePreviewGeneration {
      return
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds, error: error)
      } else if authStore.isCurrentScope(frozenScope) {
        errorMessage = error.localizedDescription
      }
    } catch is CancellationError {
      return
    } catch {
      if authStore.isCurrentScope(frozenScope) {
        errorMessage = "预览准备失败：\(error.localizedDescription)"
      }
    }
  }

  private func startScopedUpload(_ item: PendingUploadAttachment, context: BoundAttachmentPickerContext) {
    activeUploadTask?.cancel()
    activeUploadTask = authStore.trackTask {
      await upload(item, context: context)
    }
  }

  private func upload(
    _ item: PendingUploadAttachment,
    context: BoundAttachmentPickerContext
  ) async {
    guard !Task.isCancelled,
          context.isValid(
            in: authStore,
            currentSpaceID: spaceID,
            currentTargetType: targetType,
            currentTargetID: targetID
          )
    else {
      return
    }
    guard item.data.count <= PendingUploadAttachment.maxSizeBytes else {
      errorMessage = "文件超过 20 MiB 上限。"
      return
    }
    isUploading = true
    errorMessage = nil
    defer { isUploading = false }
    do {
      let uploaded = try await authStore.uploadAttachmentWithBoundContext(
        context,
        currentSpaceID: spaceID,
        currentTargetType: targetType,
        currentTargetID: targetID,
        attachment: item
      )
      guard !Task.isCancelled,
            context.isValid(
              in: authStore,
              currentSpaceID: spaceID,
              currentTargetType: targetType,
              currentTargetID: targetID
            )
      else {
        return
      }
      attachments.insert(uploaded, at: 0)
    } catch LedgerAPIError.sessionScopeChanged {
      return
    } catch let error as LedgerAPIError {
      if !error.isSessionInvalidated && authStore.isCurrentScope(context.expectedScope) {
        errorMessage = error.localizedDescription
      }
    } catch is CancellationError {
      return
    } catch {
      if authStore.isCurrentScope(context.expectedScope) {
        errorMessage = error.localizedDescription
      }
    }
  }

  private func delete(_ file: AttachmentDTO) async {
    guard let frozenScope = authStore.currentScope else { return }
    let creds: LedgerAPIClient.RequestCredentials
    do {
      creds = try await authStore.resolveActiveCredentials(forFrozenScope: frozenScope)
    } catch {
      return
    }
    errorMessage = nil
    do {
      _ = try await authStore.api.deleteAttachment(fileID: file.id, credentials: creds)
      guard authStore.isCurrentScope(frozenScope) else { return }
      attachments.removeAll { $0.id == file.id }
      pendingDeleteAttachment = nil
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds, error: error)
      } else if authStore.isCurrentScope(frozenScope) {
        errorMessage = error.localizedDescription
      }
    } catch {
      if authStore.isCurrentScope(frozenScope) {
        errorMessage = error.localizedDescription
      }
    }
  }

  private func handlePhotoSelection(
    _ item: PhotosPickerItem,
    context: BoundAttachmentPickerContext
  ) async {
    guard !Task.isCancelled,
          context.isValid(
            in: authStore,
            currentSpaceID: spaceID,
            currentTargetType: targetType,
            currentTargetID: targetID
          )
    else {
      return
    }
    guard let data = try? await item.loadTransferable(type: Data.self) else {
      if authStore.isCurrentScope(context.expectedScope) {
        errorMessage = "无法读取所选相册图片。"
      }
      return
    }
    // P0-1 + R2 P1-6: Re-check bound context AFTER async photo read — abort silently if account/server/target switched!
    guard !Task.isCancelled,
          context.isValid(
            in: authStore,
            currentSpaceID: spaceID,
            currentTargetType: targetType,
            currentTargetID: targetID
          )
    else {
      return
    }
    let ext = item.supportedContentTypes.first?.preferredFilenameExtension ?? "jpg"
    let filename = "receipt-\(Int(Date().timeIntervalSince1970)).\(ext)"
    let mime = PendingUploadAttachment.inferMimeType(
      filename: filename,
      declared: item.supportedContentTypes.first?.preferredMIMEType
    ) ?? "image/jpeg"
    await upload(
      PendingUploadAttachment(filename: filename, mimeType: mime, data: data),
      context: context
    )
  }

  private func handleFileImport(_ result: Result<[URL], Error>, context: BoundAttachmentPickerContext?) {
    guard let context,
          context.isValid(
            in: authStore,
            currentSpaceID: spaceID,
            currentTargetType: targetType,
            currentTargetID: targetID
          )
    else {
      return
    }
    guard case .success(let urls) = result, let url = urls.first else { return }
    let accessed = url.startAccessingSecurityScopedResource()
    defer { if accessed { url.stopAccessingSecurityScopedResource() } }
    do {
      let data = try Data(contentsOf: url)
      let filename = url.lastPathComponent
      guard let mime = PendingUploadAttachment.inferMimeType(filename: filename) else {
        errorMessage = "仅支持 JPEG、PNG、WebP、HEIC/HEIF 图片或 PDF 文件。"
        return
      }
      startScopedUpload(
        PendingUploadAttachment(filename: filename, mimeType: mime, data: data),
        context: context
      )
    } catch {
      errorMessage = "读取文件失败：\(error.localizedDescription)"
    }
  }
}
