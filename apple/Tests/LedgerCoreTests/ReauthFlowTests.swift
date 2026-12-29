import XCTest

/// Verifies `403 reauth_required` pauses sensitive action without logging out,
/// validates password via `POST /api/auth/reauth`, and automatically replays the original action once.
@MainActor
final class ReauthFlowTests: XCTestCase {
  func testReauthRequiredPausesWithoutLogoutAndReplaysOriginalActionOnce() async throws {
    let tempDir = try TestFixtures.makeTempDirectory(prefix: "reauth-tests")
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let clock = MutableClock()
    let hasReauthedOnServer = LockedBox(false)
    let deleteAttempts = LockedBox(0)

    let transport = MockHTTPTransport { req in
      if req.method == "DELETE" && req.url.path == "/api/mobile/auth/sessions/ses_other_01" {
        deleteAttempts.withLock { $0 += 1 }
        if !hasReauthedOnServer.value {
          return try TestFixtures.problemResponse(
            status: 403,
            code: "reauth_required",
            details: ["reauth_window_seconds": 600]
          )
        }
        return HTTPResponse(statusCode: 204)
      }
      if req.method == "POST" && req.url.path == "/api/auth/reauth" {
        let body = try JSONDecoder().decode(ReauthRequest.self, from: req.body ?? Data())
        if body.password != "correct-master-password" {
          return try TestFixtures.problemResponse(status: 401, code: "invalid_credentials")
        }
        hasReauthedOnServer.withLock { $0 = true }
        let exp = SpaceDateHelper.formatISO8601(clock.now.addingTimeInterval(600))
        return try TestFixtures.jsonResponse(ReauthResponse(reauthed: true, reauthExpiresAt: exp, reauthWindowSeconds: 600))
      }
      return HTTPResponse(statusCode: 404)
    }

    let api = LedgerAPIClient(transport: transport)
    let auth = AuthSessionStore(
      api: api,
      credentialStore: InMemorySessionStore(),
      snapshotStore: SnapshotStore(baseDirectory: tempDir.appendingPathComponent("snap", isDirectory: true)),
      outboxStore: OfflineOutboxStore(baseDirectory: tempDir.appendingPathComponent("outbox", isDirectory: true)),
      quickLookStore: QuickLookTempStore(baseDirectory: tempDir.appendingPathComponent("ql", isDirectory: true)),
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

    let targetSession = SessionSummaryDTO(
      id: "ses_other_01",
      sessionKind: "mobile",
      platform: "ios",
      deviceLabel: "iPad mini",
      createdAt: "2026-12-20T00:00:00Z",
      lastSeenAt: "2026-12-29T12:00:00Z",
      expiresAt: "2027-01-29T00:00:00Z",
      absoluteExpiresAt: "2027-03-20T00:00:00Z",
      isCurrent: false
    )

    // Launch revokeSession in a background Task — it will suspend when server responds 403 reauth_required.
    let revokeTask = Task { @MainActor in
      await auth.revokeSession(targetSession)
    }

    // Yield until ReauthPrompt appears
    for _ in 0..<40 where auth.reauthPrompt == nil {
      await Task.yield()
    }

    XCTAssertNotNil(auth.reauthPrompt, "403 reauth_required MUST open ReauthSheet")
    XCTAssertTrue(auth.isAuthenticated, "403 reauth_required MUST NEVER log the user out")
    XCTAssertEqual(deleteAttempts.value, 1)

    // Wrong password stays in ReauthSheet and MUST NOT log out
    await auth.submitReauthPassword("wrong-password-123")
    XCTAssertNotNil(auth.reauthPrompt)
    XCTAssertNotNil(auth.reauthPrompt?.errorMessage)
    XCTAssertTrue(auth.isAuthenticated, "Wrong password in Reauth MUST NOT trigger session logout")

    // Correct password unlocks 10m window and automatically replays DELETE once
    await auth.submitReauthPassword("correct-master-password")
    let revoked = await revokeTask.value

    XCTAssertTrue(revoked)
    XCTAssertNil(auth.reauthPrompt)
    XCTAssertTrue(auth.isAuthenticated)
    XCTAssertEqual(deleteAttempts.value, 2, "Original action must replay exactly once after reauth")
    XCTAssertEqual(auth.reauthRemainingSeconds(), 600)
  }
}
