import XCTest

/// Verifies QuickLook temp file hygiene (`0600`, path sanitization, immediate cleanup on disappear/switch/401/cold-start)
/// and strict privacy mask policy (iOS ONLY `.background`, NEVER `.inactive`; macOS ONLY `isHidden`; toggleable).
final class PrivacyAndQuickLookTests: XCTestCase {
  func testQuickLookTempStorePermissionsSanitizationAndCleanup() async throws {
    let tempDir = try TestFixtures.makeTempDirectory(prefix: "ql-tests")
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let store = QuickLookTempStore(baseDirectory: tempDir.appendingPathComponent("ql", isDirectory: true))
    let payload = Data("fake-pdf-bytes".utf8)

    // Path traversal characters in filename/attachmentID must be sanitized safely inside temp store.
    let fileURL = try await store.writePreviewFile(
      data: payload,
      attachmentID: "../evil/att_1",
      filename: "../../receipt.pdf",
      sessionGen: 7
    )

    XCTAssertTrue(fileURL.standardizedFileURL.path.hasPrefix(tempDir.standardizedFileURL.path))
    XCTAssertTrue(FileManager.default.fileExists(atPath: fileURL.path))

    let attrs = try FileManager.default.attributesOfItem(atPath: fileURL.path)
    let perms = (attrs[.posixPermissions] as? NSNumber)?.intValue
    XCTAssertEqual(perms, 0o600, "QuickLook preview files must be 0600 owner-only")

    // Clearing session generation removes the preview file immediately
    await store.clearSession(sessionGen: 7)
    XCTAssertFalse(FileManager.default.fileExists(atPath: fileURL.path))

    // Cold-start synchronous sweep clears any leftover files across generations
    let leftover = try await store.writePreviewFile(
      data: payload,
      attachmentID: "att_2",
      filename: "invoice.png",
      sessionGen: 9
    )
    XCTAssertTrue(FileManager.default.fileExists(atPath: leftover.path))
    QuickLookTempStore.clearAllSynchronously(baseDirectory: store.baseDirectory)
    XCTAssertFalse(FileManager.default.fileExists(atPath: leftover.path))
  }

  func testIOSPrivacyMaskOnlyTriggersOnBackgroundNeverInactive() {
    XCTAssertTrue(PrivacyMaskPolicy.defaultPrivacyMaskEnabled)

    // Active -> never masked
    XCTAssertFalse(PrivacyMaskPolicy.shouldShowIOSPrivacyMask(isEnabled: true, isAuthenticated: true, phase: .active))
    // CRITICAL (AUDIT_AND_UPGRADE_PLAN §2.2 #2): .inactive MUST NEVER trigger privacy mask!
    XCTAssertFalse(PrivacyMaskPolicy.shouldShowIOSPrivacyMask(isEnabled: true, isAuthenticated: true, phase: .inactive))
    // Background -> masked when enabled & authenticated
    XCTAssertTrue(PrivacyMaskPolicy.shouldShowIOSPrivacyMask(isEnabled: true, isAuthenticated: true, phase: .background))
    // Toggleable off -> never masked even in background
    XCTAssertFalse(PrivacyMaskPolicy.shouldShowIOSPrivacyMask(isEnabled: false, isAuthenticated: true, phase: .background))
    // Signed out -> never masked
    XCTAssertFalse(PrivacyMaskPolicy.shouldShowIOSPrivacyMask(isEnabled: true, isAuthenticated: false, phase: .background))
  }

  func testMacPrivacyMaskOnlyTriggersOnHiddenNotUnfocused() {
    // Unfocused visible window (side-by-side office work) -> NOT masked
    XCTAssertFalse(PrivacyMaskPolicy.shouldShowMacPrivacyMask(isEnabled: true, isAuthenticated: true, isApplicationHidden: false))
    // Explicitly hidden (⌘H) -> masked when enabled
    XCTAssertTrue(PrivacyMaskPolicy.shouldShowMacPrivacyMask(isEnabled: true, isAuthenticated: true, isApplicationHidden: true))
    // Toggle off -> never masked
    XCTAssertFalse(PrivacyMaskPolicy.shouldShowMacPrivacyMask(isEnabled: false, isAuthenticated: true, isApplicationHidden: true))
  }

  @MainActor
  func testBiometricLockTimeoutOnlyCountsFromBackgroundNotInactive() async throws {
    let tempDir = try TestFixtures.makeTempDirectory(prefix: "bio-tests")
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let clock = MutableClock()
    let auth = AuthSessionStore(
      api: LedgerAPIClient(transport: MockHTTPTransport { _ in HTTPResponse(statusCode: 204) }),
      credentialStore: InMemorySessionStore(),
      snapshotStore: SnapshotStore(baseDirectory: tempDir.appendingPathComponent("s", isDirectory: true)),
      outboxStore: OfflineOutboxStore(baseDirectory: tempDir.appendingPathComponent("o", isDirectory: true)),
      quickLookStore: QuickLookTempStore(baseDirectory: tempDir.appendingPathComponent("q", isDirectory: true)),
      initialLastOrigin: TestFixtures.originA,
      clock: clock.provider()
    )
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        now: clock.now
      )
    )

    // Pulling down notification center (.inactive) MUST NOT trigger privacy mask or biometric lock
    auth.handleIOSScenePhase(.inactive, privacyMaskEnabled: true, biometricLockEnabled: true, biometricTimeout: .immediate)
    XCTAssertFalse(auth.showPrivacyMask)
    XCTAssertNil(auth.backgroundedAt)

    auth.handleIOSScenePhase(.active, privacyMaskEnabled: true, biometricLockEnabled: true, biometricTimeout: .immediate)
    XCTAssertFalse(auth.isLockedByBiometrics)

    // Entering .background enables privacy mask and starts timer
    auth.handleIOSScenePhase(.background, privacyMaskEnabled: true, biometricLockEnabled: true, biometricTimeout: .oneMinute)
    XCTAssertTrue(auth.showPrivacyMask)
    XCTAssertNotNil(auth.backgroundedAt)

    // Returning after 30s (< 1m) -> unlocked
    clock.advance(seconds: 30)
    auth.handleIOSScenePhase(.active, privacyMaskEnabled: true, biometricLockEnabled: true, biometricTimeout: .oneMinute)
    XCTAssertFalse(auth.showPrivacyMask)
    XCTAssertFalse(auth.isLockedByBiometrics)

    // Returning after 65s (>= 1m) -> locked
    auth.handleIOSScenePhase(.background, privacyMaskEnabled: true, biometricLockEnabled: true, biometricTimeout: .oneMinute)
    clock.advance(seconds: 65)
    auth.handleIOSScenePhase(.active, privacyMaskEnabled: true, biometricLockEnabled: true, biometricTimeout: .oneMinute)
    XCTAssertTrue(auth.isLockedByBiometrics)
  }
}
