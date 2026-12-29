import Foundation
import LocalAuthentication

/// Platform-agnostic lifecycle phase mirrored from SwiftUI `ScenePhase` for unit-testable policy evaluation.
public enum AppLifecyclePhase: Equatable, Sendable {
  case active
  case inactive
  case background
}

public enum BiometricLockTimeout: Int, CaseIterable, Identifiable, Codable, Sendable {
  case immediate = 0
  case oneMinute = 60
  case fiveMinutes = 300

  public var id: Int { rawValue }

  public var label: String {
    switch self {
    case .immediate: return "立即"
    case .oneMinute: return "1 分钟"
    case .fiveMinutes: return "5 分钟"
    }
  }

  public var interval: TimeInterval {
    TimeInterval(rawValue)
  }
}

public enum BiometricEvaluationOutcome: Equatable, Sendable {
  case authenticated
  case failed(reason: String)
  case unavailable(reason: String)
}

/// Narrow Seam for biometric/device-passcode unlock (`LAContext` `.deviceOwnerAuthentication`).
/// Enables deterministic fail-closed testing without invoking host Touch ID / Face ID UI.
public protocol BiometricAuthEvaluating: Sendable {
  func evaluateDeviceOwner(localizedReason: String) async -> BiometricEvaluationOutcome
}

public struct SystemBiometricAuthEvaluator: BiometricAuthEvaluating, Sendable {
  public init() {}

  public func evaluateDeviceOwner(localizedReason: String) async -> BiometricEvaluationOutcome {
    let context = LAContext()
    var authError: NSError?
    guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &authError) else {
      let detail = authError?.localizedDescription ?? "当前设备未配置面容 ID、触控 ID 或系统密码。"
      return .unavailable(reason: detail)
    }
    do {
      let ok = try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: localizedReason)
      return ok ? .authenticated : .failed(reason: "身份验证未通过，请重试。")
    } catch {
      return .failed(reason: error.localizedDescription)
    }
  }
}

/// Pure, unit-testable privacy mask and biometric lock policy.
/// Hard rules (aligned with DESIGN_SYSTEM.md §2.5, AUDIT_AND_UPGRADE_PLAN.md §2.2 #2 & P1-5):
/// 1. iOS privacy mask ONLY activates when `phase == .background` — NEVER intercepts `.inactive`
///    (notification center, control center, Face ID prompt, camera, or file picker never flash mask).
/// 2. macOS privacy mask ONLY activates when `isApplicationHidden == true` — never masks unfocused windows.
/// 3. Privacy mask is toggleable in Settings (defaults to `true`).
/// 4. Biometric lock activates on cold start when enabled & authenticated, records background/hide timestamp,
///    and FAILS CLOSED when biometrics/passcode are unavailable or fail.
public enum PrivacyMaskPolicy: Sendable {
  public static let defaultPrivacyMaskEnabled = true

  public static func shouldShowIOSPrivacyMask(
    isEnabled: Bool,
    isAuthenticated: Bool,
    phase: AppLifecyclePhase
  ) -> Bool {
    guard isEnabled, isAuthenticated else { return false }
    return phase == .background
  }

  public static func shouldShowMacPrivacyMask(
    isEnabled: Bool,
    isAuthenticated: Bool,
    isApplicationHidden: Bool
  ) -> Bool {
    guard isEnabled, isAuthenticated else { return false }
    return isApplicationHidden
  }

  public static func shouldLockOnColdStart(
    biometricLockEnabled: Bool,
    isAuthenticated: Bool
  ) -> Bool {
    biometricLockEnabled && isAuthenticated
  }

  public static func shouldLockOnReturnToForeground(
    biometricLockEnabled: Bool,
    isAuthenticated: Bool,
    backgroundedAt: Date?,
    now: Date,
    timeout: BiometricLockTimeout
  ) -> Bool {
    guard biometricLockEnabled, isAuthenticated, let backgroundedAt else {
      return false
    }
    let elapsed = now.timeIntervalSince(backgroundedAt)
    return elapsed >= timeout.interval
  }
}
