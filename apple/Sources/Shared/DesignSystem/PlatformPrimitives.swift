import SwiftUI

/// Cross-platform primitives preventing iOS-only API leaks in `Sources/Shared/`.
public enum PlatformToolbarRole: Sendable {
  case leading
  case trailing
  case confirmation
  case cancellation

  public var placement: ToolbarItemPlacement {
    switch self {
    case .leading:
      #if os(iOS)
      return .topBarLeading
      #else
      return .navigation
      #endif
    case .trailing:
      #if os(iOS)
      return .topBarTrailing
      #else
      return .primaryAction
      #endif
    case .confirmation:
      return .confirmationAction
    case .cancellation:
      return .cancellationAction
    }
  }
}

public extension View {
  @ViewBuilder
  func inlineNavigationTitleStyle() -> some View {
    #if os(iOS)
    self.navigationBarTitleDisplayMode(.inline)
    #else
    self
    #endif
  }

  @ViewBuilder
  func ledgerNumericKeyboard() -> some View {
    #if os(iOS)
    self.keyboardType(.decimalPad)
    #else
    self
    #endif
  }

  @ViewBuilder
  func ledgerURLKeyboard() -> some View {
    #if os(iOS)
    self
      .keyboardType(.URL)
      .textInputAutocapitalization(.never)
      .autocorrectionDisabled()
    #else
    self.autocorrectionDisabled()
    #endif
  }

  @ViewBuilder
  func ledgerUsernameKeyboard() -> some View {
    #if os(iOS)
    self
      .textInputAutocapitalization(.never)
      .autocorrectionDisabled()
    #else
    self.autocorrectionDisabled()
    #endif
  }

  @ViewBuilder
  func ledgerCanvasBackground() -> some View {
    self.background(DesignTokens.bgCanvas.ignoresSafeArea())
  }
}
