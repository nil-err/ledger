import PhotosUI
import QuickLook
import SwiftUI
import UniformTypeIdentifiers

/// Reusable Attachment list + upload + QuickLook preview section (`GET/POST/DELETE /api/web/files`).
/// Guarantees zero leftover preview temp files: immediately wipes `QuickLookTempStore` on disappear.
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
                    Task { await openQuickLook(for: file) }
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
    .onDisappear {
      previewURL = nil
      previewURLs = []
      if let gen = authStore.activeSession?.sessionGen {
        Task { await authStore.quickLookStore.clearSession(sessionGen: gen) }
      } else {
        QuickLookTempStore.clearAllSynchronously()
      }
    }
    .quickLookPreview($previewURL, in: previewURLs)
    .fileImporter(
      isPresented: $isFileImporterPresented,
      allowedContentTypes: [.image, .pdf],
      allowsMultipleSelection: false
    ) { result in
      handleFileImport(result)
    }
    .onChange(of: selectedPhotoItem) { _, newItem in
      guard let newItem else { return }
      Task {
        await handlePhotoSelection(newItem)
        selectedPhotoItem = nil
      }
    }
    #if os(iOS)
    .sheet(isPresented: $isCameraPresented) {
      IOSCameraPicker { captured in
        isCameraPresented = false
        if let captured {
          Task { await upload(captured) }
        }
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

      Button {
        isFileImporterPresented = true
      } label: {
        Label("文件", systemImage: "doc.badge.plus")
          .font(LedgerFont.meta.weight(.semibold))
      }
      .buttonStyle(LedgerSecondaryButtonStyle())
    }
  }

  private func loadAttachments() async {
    guard let creds = authStore.activeSession?.credentials else { return }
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
      guard authStore.isCurrentScope(creds.scope) else { return }
      attachments = list
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds.scope, error: error)
      } else {
        errorMessage = error.localizedDescription
      }
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  private func openQuickLook(for file: AttachmentDTO) async {
    guard let creds = authStore.activeSession?.credentials else { return }
    downloadingID = file.id
    errorMessage = nil
    defer { downloadingID = nil }
    do {
      let bytes = try await authStore.api.downloadAttachmentContent(fileID: file.id, credentials: creds)
      guard authStore.isCurrentScope(creds.scope) else { return }
      let tempURL = try await authStore.quickLookStore.writePreviewFile(
        data: bytes,
        attachmentID: file.id,
        filename: file.filename,
        sessionGen: creds.scope.sessionGen
      )
      previewURLs = [tempURL]
      previewURL = tempURL
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds.scope, error: error)
      } else {
        errorMessage = error.localizedDescription
      }
    } catch {
      errorMessage = "预览准备失败：\(error.localizedDescription)"
    }
  }

  private func upload(_ item: PendingUploadAttachment) async {
    guard let creds = authStore.activeSession?.credentials else { return }
    guard item.data.count <= PendingUploadAttachment.maxSizeBytes else {
      errorMessage = "文件超过 20 MiB 上限。"
      return
    }
    isUploading = true
    errorMessage = nil
    defer { isUploading = false }
    do {
      let uploaded = try await authStore.api.uploadAttachment(
        spaceID: spaceID,
        targetType: targetType,
        targetID: targetID,
        filename: item.filename,
        mimeType: item.mimeType,
        data: item.data,
        credentials: creds
      )
      guard authStore.isCurrentScope(creds.scope) else { return }
      attachments.insert(uploaded, at: 0)
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds.scope, error: error)
      } else {
        errorMessage = error.localizedDescription
      }
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  private func delete(_ file: AttachmentDTO) async {
    guard let creds = authStore.activeSession?.credentials else { return }
    errorMessage = nil
    do {
      _ = try await authStore.api.deleteAttachment(fileID: file.id, credentials: creds)
      guard authStore.isCurrentScope(creds.scope) else { return }
      attachments.removeAll { $0.id == file.id }
      pendingDeleteAttachment = nil
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds.scope, error: error)
      } else {
        errorMessage = error.localizedDescription
      }
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  private func handlePhotoSelection(_ item: PhotosPickerItem) async {
    guard let data = try? await item.loadTransferable(type: Data.self) else {
      errorMessage = "无法读取所选相册图片。"
      return
    }
    let ext = item.supportedContentTypes.first?.preferredFilenameExtension ?? "jpg"
    let filename = "receipt-\(Int(Date().timeIntervalSince1970)).\(ext)"
    let mime = PendingUploadAttachment.inferMimeType(
      filename: filename,
      declared: item.supportedContentTypes.first?.preferredMIMEType
    ) ?? "image/jpeg"
    await upload(PendingUploadAttachment(filename: filename, mimeType: mime, data: data))
  }

  private func handleFileImport(_ result: Result<[URL], Error>) {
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
      Task {
        await upload(PendingUploadAttachment(filename: filename, mimeType: mime, data: data))
      }
    } catch {
      errorMessage = "读取文件失败：\(error.localizedDescription)"
    }
  }
}
