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
  @State private var isFileImporterPresented = false
  @State private var isCameraPresented = false
  @State private var pendingDeleteAttachment: AttachmentDTO?

  // P0-1 & P1-7: Frozen picker scopes + tracked cancellable tasks
  @State private var frozenPickerScope: SessionScope?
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
    .onDisappear {
      teardownInFlightTasksAndPreviews()
    }
    .quickLookPreview($previewURL, in: previewURLs)
    .fileImporter(
      isPresented: $isFileImporterPresented,
      allowedContentTypes: [.image, .pdf],
      allowsMultipleSelection: false
    ) { result in
      // P0-1: Use the scope frozen BEFORE the file importer was presented!
      let capturedScope = frozenPickerScope
      frozenPickerScope = nil
      handleFileImport(result, frozenScope: capturedScope)
    }
    .onChange(of: selectedPhotoItem) { _, newItem in
      guard let newItem else { return }
      // P0-1: Capture frozen scope BEFORE async `loadTransferable` begins!
      guard let capturedScope = frozenPickerScope ?? authStore.currentScope else {
        selectedPhotoItem = nil
        return
      }
      frozenPickerScope = nil
      activeUploadTask?.cancel()
      let capturedSpace = spaceID
      let capturedTargetType = targetType
      let capturedTargetID = targetID
      activeUploadTask = authStore.trackTask {
        await handlePhotoSelection(
          newItem,
          frozenScope: capturedScope,
          spaceID: capturedSpace,
          targetType: capturedTargetType,
          targetID: capturedTargetID
        )
        selectedPhotoItem = nil
      }
    }
    #if os(iOS)
    .sheet(isPresented: $isCameraPresented) {
      IOSCameraPicker { captured in
        let capturedScope = frozenPickerScope
        frozenPickerScope = nil
        isCameraPresented = false
        guard let captured, let capturedScope else { return }
        startScopedUpload(captured, frozenScope: capturedScope)
      }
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

  private var uploadMenu: some View {
    HStack(spacing: DesignTokens.Spacing.sm) {
      #if os(iOS)
      if IOSCameraPicker.isCameraAvailable {
        Button {
          frozenPickerScope = authStore.currentScope
          isCameraPresented = true
        } label: {
          Label("拍照", systemImage: "camera")
            .font(LedgerFont.meta.weight(.semibold))
        }
        .buttonStyle(LedgerSecondaryButtonStyle())
      }
      #endif

      PhotosPicker(selection: $selectedPhotoItem, matching: .images) {
        Label("相册", systemImage: "photo")
          .font(LedgerFont.meta.weight(.semibold))
          .foregroundStyle(DesignTokens.textPrimary)
          .padding(.horizontal, 10)
          .padding(.vertical, 7)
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
      .simultaneousGesture(TapGesture().onEnded {
        frozenPickerScope = authStore.currentScope
      })

      Button {
        frozenPickerScope = authStore.currentScope
        isFileImporterPresented = true
      } label: {
        Label("文件", systemImage: "doc.badge.plus")
          .font(LedgerFont.meta.weight(.semibold))
      }
      .buttonStyle(LedgerSecondaryButtonStyle())
    }
  }

  /// P1-7 & P0-1: Synchronously cancels in-flight downloads/uploads, invalidates preview generation,
  /// and wipes QuickLook temporary files so late completions can never recreate temp files.
  private func teardownInFlightTasksAndPreviews() {
    activeDownloadTask?.cancel()
    activeDownloadTask = nil
    activeUploadTask?.cancel()
    activeUploadTask = nil
    frozenPickerScope = nil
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

  /// P1-7: Tracks download task and binds a monotonic preview generation token.
  private func startQuickLookDownload(for file: AttachmentDTO) {
    guard let frozenScope = authStore.currentScope else { return }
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
      guard !Task.isCancelled, authStore.isCurrentScope(frozenScope) else {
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

  private func startScopedUpload(_ item: PendingUploadAttachment, frozenScope: SessionScope) {
    let capturedSpace = spaceID
    let capturedTargetType = targetType
    let capturedTargetID = targetID
    activeUploadTask?.cancel()
    activeUploadTask = authStore.trackTask {
      await upload(
        item,
        frozenScope: frozenScope,
        spaceID: capturedSpace,
        targetType: capturedTargetType,
        targetID: capturedTargetID
      )
    }
  }

  private func upload(
    _ item: PendingUploadAttachment,
    frozenScope: SessionScope,
    spaceID: String,
    targetType: AttachmentTargetType,
    targetID: String
  ) async {
    guard !Task.isCancelled, authStore.isCurrentScope(frozenScope) else { return }
    guard item.data.count <= PendingUploadAttachment.maxSizeBytes else {
      errorMessage = "文件超过 20 MiB 上限。"
      return
    }
    isUploading = true
    errorMessage = nil
    defer { isUploading = false }
    do {
      let uploaded = try await authStore.uploadAttachmentScoped(
        frozenScope: frozenScope,
        spaceID: spaceID,
        targetType: targetType,
        targetID: targetID,
        attachment: item
      )
      guard !Task.isCancelled, authStore.isCurrentScope(frozenScope) else { return }
      attachments.insert(uploaded, at: 0)
    } catch LedgerAPIError.sessionScopeChanged {
      return
    } catch let error as LedgerAPIError {
      if !error.isSessionInvalidated && authStore.isCurrentScope(frozenScope) {
        errorMessage = error.localizedDescription
      }
    } catch is CancellationError {
      return
    } catch {
      if authStore.isCurrentScope(frozenScope) {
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
    frozenScope: SessionScope,
    spaceID: String,
    targetType: AttachmentTargetType,
    targetID: String
  ) async {
    guard !Task.isCancelled, authStore.isCurrentScope(frozenScope) else { return }
    guard let data = try? await item.loadTransferable(type: Data.self) else {
      if authStore.isCurrentScope(frozenScope) {
        errorMessage = "无法读取所选相册图片。"
      }
      return
    }
    // P0-1: Re-check frozen scope AFTER async photo read — abort if account/server switched!
    guard !Task.isCancelled, authStore.isCurrentScope(frozenScope) else { return }
    let ext = item.supportedContentTypes.first?.preferredFilenameExtension ?? "jpg"
    let filename = "receipt-\(Int(Date().timeIntervalSince1970)).\(ext)"
    let mime = PendingUploadAttachment.inferMimeType(
      filename: filename,
      declared: item.supportedContentTypes.first?.preferredMIMEType
    ) ?? "image/jpeg"
    await upload(
      PendingUploadAttachment(filename: filename, mimeType: mime, data: data),
      frozenScope: frozenScope,
      spaceID: spaceID,
      targetType: targetType,
      targetID: targetID
    )
  }

  private func handleFileImport(_ result: Result<[URL], Error>, frozenScope: SessionScope?) {
    guard let frozenScope, authStore.isCurrentScope(frozenScope) else { return }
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
        frozenScope: frozenScope
      )
    } catch {
      errorMessage = "读取文件失败：\(error.localizedDescription)"
    }
  }
}
