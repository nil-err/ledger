import SwiftUI
import UIKit

/// Thin `UIImagePickerController(.camera)` bridge for capturing receipts on iOS.
public struct IOSCameraPicker: UIViewControllerRepresentable {
  public let onComplete: (PendingUploadAttachment?) -> Void

  public static var isCameraAvailable: Bool {
    UIImagePickerController.isSourceTypeAvailable(.camera)
  }

  public init(onComplete: @escaping (PendingUploadAttachment?) -> Void) {
    self.onComplete = onComplete
  }

  public func makeCoordinator() -> Coordinator {
    Coordinator(onComplete: onComplete)
  }

  public func makeUIViewController(context: Context) -> UIImagePickerController {
    let picker = UIImagePickerController()
    picker.sourceType = .camera
    picker.allowsEditing = false
    picker.delegate = context.coordinator
    return picker
  }

  public func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

  public final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
    let onComplete: (PendingUploadAttachment?) -> Void

    init(onComplete: @escaping (PendingUploadAttachment?) -> Void) {
      self.onComplete = onComplete
    }

    public func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
      onComplete(nil)
    }

    public func imagePickerController(
      _ picker: UIImagePickerController,
      didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
    ) {
      guard let image = info[.originalImage] as? UIImage,
            let jpeg = image.jpegData(compressionQuality: 0.85)
      else {
        onComplete(nil)
        return
      }
      let filename = "receipt-\(Int(Date().timeIntervalSince1970)).jpg"
      onComplete(PendingUploadAttachment(filename: filename, mimeType: "image/jpeg", data: jpeg))
    }
  }
}
