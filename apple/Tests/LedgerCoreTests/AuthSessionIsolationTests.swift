import XCTest

/// Verifies Red-Team C1 all 5 isolation scenarios + C2 90-day absolute cap & origin binding.
@MainActor
final class AuthSessionIsolationTests: XCTestCase {
  private var tempDir: URL!

  override func setUp() async throws {
    tempDir = try TestFixtures.makeTempDirectory(prefix: "auth-c1")
  }

  override func tearDown() async throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  private func makeStores(
    transport: MockHTTPTransport,
    clock: MutableClock,
    credentialStore: InMemorySessionStore = InMemorySessionStore()
  ) -> (AuthSessionStore, OverviewStore, SnapshotStore, OfflineOutboxStore, QuickLookTempStore) {
    let api = LedgerAPIClient(transport: transport)
    let snapshots = SnapshotStore(baseDirectory: tempDir.appendingPathComponent("caches-snapshots", isDirectory: true))
    let outbox = OfflineOutboxStore(baseDirectory: tempDir.appendingPathComponent("app-support-outbox", isDirectory: true))
    let quickLook = QuickLookTempStore(baseDirectory: tempDir.appendingPathComponent("tmp-quicklook", isDirectory: true))
    let auth = AuthSessionStore(
      api: api,
      credentialStore: credentialStore,
      snapshotStore: snapshots,
      outboxStore: outbox,
      quickLookStore: quickLook,
      initialLastOrigin: TestFixtures.originA,
      clock: clock.provider()
    )
    let overview = OverviewStore(authStore: auth, api: api, snapshotStore: snapshots, clock: clock.provider())
    return (auth, overview, snapshots, outbox, quickLook)
  }

  // C1 Scenario 1: 401 totp_required stays on login screen and preserves entered credentials.
  func testTotpRequiredChallengeStaysOnLoginAndPreservesCredentials() async throws {
    let clock = MutableClock()
    let transport = MockHTTPTransport { request in
      guard request.url.path == "/api/mobile/auth/login" else {
        return try TestFixtures.problemResponse(status: 404, code: "not_found")
      }
      let body = try JSONDecoder().decode(MobileLoginRequest.self, from: request.body ?? Data())
      if body.totpCode == nil {
        return try TestFixtures.problemResponse(
          status: 401,
          code: "totp_required",
          details: ["totp_required": true]
        )
      }
      if body.totpCode == "000000" {
        return try TestFixtures.problemResponse(
          status: 401,
          code: "totp_invalid",
          details: ["totp_required": true]
        )
      }
      return try TestFixtures.jsonResponse(
        TestFixtures.loginResponse(
          userID: "usr_alice",
          displayName: "Alice",
          token: "ldg_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          now: clock.now
        )
      )
    }

    let (auth, _, _, _, _) = makeStores(transport: transport, clock: clock)
    auth.serverURLInput = TestFixtures.originA
    auth.usernameInput = "alice"
    auth.passwordInput = "correct-horse-battery"

    // Step 1: password matched, TOTP missing -> 401 totp_required
    await auth.login()
    XCTAssertFalse(auth.isAuthenticated)
    XCTAssertTrue(auth.requiresTotpChallenge)
    XCTAssertEqual(auth.usernameInput, "alice", "Username must never be cleared on totp_required")
    XCTAssertEqual(auth.passwordInput, "correct-horse-battery", "Password must never be cleared on totp_required")

    // Step 2: wrong TOTP -> 401 totp_invalid stays on login, keeps password, clears only TOTP input
    auth.secondFactorInput = "000000"
    await auth.login()
    XCTAssertFalse(auth.isAuthenticated)
    XCTAssertTrue(auth.requiresTotpChallenge)
    XCTAssertEqual(auth.passwordInput, "correct-horse-battery")
    XCTAssertEqual(auth.secondFactorInput, "")

    // Step 3: valid 6-digit TOTP -> login succeeds
    auth.secondFactorInput = "123456"
    await auth.login()
    XCTAssertTrue(auth.isAuthenticated)
    XCTAssertEqual(auth.activeSession?.user.id, "usr_alice")
    XCTAssertEqual(auth.passwordInput, "", "Password cleared only after login succeeds")
  }

  // C1 Scenario 2: Late 401 from stale sessionGen NEVER logs out Account B.
  func testStaleSessionGenLate401DoesNotEvictNewAccount() async throws {
    let clock = MutableClock()
    let transport = MockHTTPTransport { _ in HTTPResponse(statusCode: 204) }
    let credStore = InMemorySessionStore()
    let (auth, _, snapshots, _, _) = makeStores(transport: transport, clock: clock, credentialStore: credStore)

    // Login as Alice (sessionGen = 1)
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        now: clock.now
      )
    )
    let aliceScope = try XCTUnwrap(auth.currentScope)

    // Switch to Bob (sessionGen = 2)
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_bob",
        displayName: "Bob",
        token: "ldg_app_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        now: clock.now
      )
    )
    let bobScope = try XCTUnwrap(auth.currentScope)
    XCTAssertNotEqual(aliceScope.sessionGen, bobScope.sessionGen)

    // Save Bob's snapshot
    let savedBob = await snapshots.save(
      OverviewCachePayload(
        summary: TestFixtures.sampleSummary(dailyExpenseCents: 77_700),
        firstPage: TestFixtures.emptyLedgerPage()
      ),
      name: "overview_default",
      spaceID: TestFixtures.sharedSpace.id,
      scope: bobScope,
      now: clock.now
    )
    XCTAssertTrue(savedBob)

    // Late 401 arrives for Alice's old sessionGen!
    let stale401 = LedgerAPIError.serverError(.init(statusCode: 401, code: "session_expired", reason: "revoked"))
    let didEvict = await auth.handleErrorIfSessionExpired(stale401, scope: aliceScope)

    XCTAssertFalse(didEvict, "Late 401 from older sessionGen MUST be discarded")
    XCTAssertTrue(auth.isAuthenticated)
    XCTAssertEqual(auth.activeSession?.user.id, "usr_bob")
    XCTAssertEqual(try credStore.load()?.userID, "usr_bob")
    let bobCached = await snapshots.load(
      OverviewCachePayload.self,
      name: "overview_default",
      spaceID: TestFixtures.sharedSpace.id,
      scope: bobScope
    )
    XCTAssertEqual(bobCached?.payload.summary.dailyExpenseNetBaseCents, 77_700)
  }

  // C1 Scenario 3: Late success response from stale sessionGen NEVER overwrites Account B's snapshot.
  func testStaleSessionGenLateSuccessWriteDoesNotOverwriteNewAccountSnapshot() async throws {
    let clock = MutableClock()
    let transport = MockHTTPTransport { _ in HTTPResponse(statusCode: 204) }
    let (auth, _, snapshots, _, _) = makeStores(transport: transport, clock: clock)

    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        now: clock.now
      )
    )
    let staleAliceScope = try XCTUnwrap(auth.currentScope)

    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_bob",
        displayName: "Bob",
        token: "ldg_app_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        now: clock.now
      )
    )
    let bobScope = try XCTUnwrap(auth.currentScope)

    // Bob persists fresh overview
    let savedBobFresh = await snapshots.save(
      OverviewCachePayload(
        summary: TestFixtures.sampleSummary(dailyExpenseCents: 99_900),
        firstPage: TestFixtures.emptyLedgerPage()
      ),
      name: "overview_default",
      spaceID: TestFixtures.sharedSpace.id,
      scope: bobScope,
      now: clock.now
    )
    XCTAssertTrue(savedBobFresh)

    // Stale in-flight Alice response tries to write snapshot AFTER Bob logged in
    let wroteStale = await snapshots.save(
      OverviewCachePayload(
        summary: TestFixtures.sampleSummary(dailyExpenseCents: 11_100),
        firstPage: TestFixtures.emptyLedgerPage()
      ),
      name: "overview_default",
      spaceID: TestFixtures.sharedSpace.id,
      scope: staleAliceScope,
      now: clock.now
    )
    XCTAssertFalse(wroteStale, "SnapshotStore MUST refuse writes from stale sessionGen")

    // Verify Bob's snapshot is untouched
    let loaded = await snapshots.load(
      OverviewCachePayload.self,
      name: "overview_default",
      spaceID: TestFixtures.sharedSpace.id,
      scope: bobScope
    )
    XCTAssertEqual(loaded?.payload.summary.dailyExpenseNetBaseCents, 99_900)
  }

  // C1 Scenario 4: Same household Space, switching User A -> User B has zero cross-user snapshot read.
  func testSameHouseholdSpaceSwitchUserIsolatesReadOnlySnapshots() async throws {
    let clock = MutableClock()
    let transport = MockHTTPTransport { _ in
      throw LedgerAPIError.networkError(message: "offline", isOffline: true)
    }
    let (auth, overview, snapshots, _, _) = makeStores(transport: transport, clock: clock)

    // Alice logs in and caches shared household space summary = 55_500
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        now: clock.now,
        spaces: [TestFixtures.sharedSpace]
      )
    )
    let aliceScope = try XCTUnwrap(auth.currentScope)
    let savedAliceShared = await snapshots.save(
      OverviewCachePayload(
        summary: TestFixtures.sampleSummary(spaceID: TestFixtures.sharedSpace.id, dailyExpenseCents: 55_500),
        firstPage: TestFixtures.emptyLedgerPage(spaceID: TestFixtures.sharedSpace.id)
      ),
      name: "overview_default",
      spaceID: TestFixtures.sharedSpace.id,
      scope: aliceScope,
      now: clock.now
    )
    XCTAssertTrue(savedAliceShared)

    // Switch to Bob in the EXACT SAME household space
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_bob",
        displayName: "Bob",
        token: "ldg_app_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        now: clock.now,
        spaces: [TestFixtures.sharedSpace]
      )
    )
    overview.resetInMemoryState()
    await overview.loadForActiveSpace(forceRefresh: false)

    XCTAssertNil(overview.summary, "User B in the same Space MUST NOT read User A's snapshot")
  }

  // C1 Scenario 5: Process kill & cold restart produces zero cross-read after 401/logout, and keeps snapshot on network error.
  func testColdRestartZeroCrossReadAndNetworkErrorPreservesSnapshot() async throws {
    let clock = MutableClock()
    let credStore = InMemorySessionStore()
    let transport = MockHTTPTransport { _ in
      throw LedgerAPIError.networkError(message: "offline", isOffline: true)
    }

    let (auth1, overview1, snapshots1, _, _) = makeStores(transport: transport, clock: clock, credentialStore: credStore)
    try await auth1.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        now: clock.now
      )
    )
    let aliceScope = try XCTUnwrap(auth1.currentScope)
    let savedAliceCold = await snapshots1.save(
      OverviewCachePayload(
        summary: TestFixtures.sampleSummary(dailyExpenseCents: 42_000),
        firstPage: TestFixtures.emptyLedgerPage()
      ),
      name: "overview_default",
      spaceID: TestFixtures.sharedSpace.id,
      scope: aliceScope,
      now: clock.now
    )
    XCTAssertTrue(savedAliceCold)

    // Simulate network failure during refresh: Alice stays logged in and read-only snapshot stays visible!
    await overview1.loadForActiveSpace(forceRefresh: true)
    XCTAssertTrue(auth1.isAuthenticated)
    XCTAssertEqual(overview1.summary?.dailyExpenseNetBaseCents, 42_000)
    XCTAssertNotNil(overview1.refreshBannerError)

    // Passive 401 evicts Alice and wipes read-only snapshots
    await auth1.handlePassiveSessionInvalidation(for: aliceScope)
    XCTAssertFalse(auth1.isAuthenticated)

    // Simulate full process kill + cold start with fresh stores pointing to same disk directory
    let (auth2, overview2, _, _, _) = makeStores(transport: transport, clock: clock, credentialStore: credStore)
    await auth2.restoreSessionOnColdStart()
    await overview2.loadForActiveSpace(forceRefresh: false)

    XCTAssertFalse(auth2.isAuthenticated)
    XCTAssertNil(overview2.summary, "Cold restart after 401 MUST read zero stale snapshot data")
  }

  // C2: 7-day foreground silent refresh respects 90-day absolute cap (day 89 rotation clamps to day 90, never day 119).
  func testSilentRefreshRespects90DayAbsoluteCapAndOriginBinding() async throws {
    let clock = MutableClock()
    let day0 = clock.now
    let day90Absolute = day0.addingTimeInterval(90 * 24 * 60 * 60)

    let transport = MockHTTPTransport { request in
      if request.url.path == "/api/mobile/auth/refresh" {
        let now = clock.now
        let clampedExp = min(now.addingTimeInterval(30 * 24 * 60 * 60), day90Absolute)
        return try TestFixtures.jsonResponse(
          MobileSessionDTO(
            token: "ldg_app_ROTATED_TOKEN_89_DAYS_1234567890123456789",
            sessionID: "ses_rotated",
            expiresAt: SpaceDateHelper.formatISO8601(clampedExp),
            absoluteExpiresAt: SpaceDateHelper.formatISO8601(day90Absolute)
          )
        )
      }
      return HTTPResponse(statusCode: 204)
    }

    let (auth, _, _, _, _) = makeStores(transport: transport, clock: clock)
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_INITIAL_TOKEN_000000000000000000000000000",
        now: day0
      )
    )

    // Advance to day 89: silent refresh fires, rotates token, and clamps expiry to day 90 (NOT day 119!)
    clock.advance(days: 89)
    await auth.refreshSessionIfNeeded()

    let rotated = try XCTUnwrap(auth.activeSession)
    XCTAssertEqual(rotated.token, "ldg_app_ROTATED_TOKEN_89_DAYS_1234567890123456789")
    XCTAssertLessThanOrEqual(rotated.expiresAt.timeIntervalSince1970, day90Absolute.timeIntervalSince1970 + 1)
    XCTAssertEqual(Int(rotated.absoluteExpiresAt.timeIntervalSince1970), Int(day90Absolute.timeIntervalSince1970))

    // Cross-origin binding check: token bound to originA MUST be refused if sent to another origin.
    let mismatchedCreds = LedgerAPIClient.RequestCredentials(
      origin: "https://evil.example.org",
      token: rotated.token,
      scope: rotated.scope
    )
    do {
      _ = try await auth.api.fetchMe(credentials: mismatchedCreds)
      XCTFail("Expected crossOriginTokenMismatch")
    } catch let error as LedgerAPIError {
      guard case .crossOriginTokenMismatch = error else {
        return XCTFail("Unexpected error: \(error)")
      }
    }
  }
}
