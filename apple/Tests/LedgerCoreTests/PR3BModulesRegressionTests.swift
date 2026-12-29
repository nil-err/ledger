import XCTest

/// Comprehensive regression suite for all PR-3B feature stores & domain invariants:
/// - Review Queue `409` optimistic lock recovery, batch funding (`remember`), cross-space zero-leak
/// - Fixed Assets strict JSON encoding (`original_cost_cents: null`, disposed status omission, scrapped field stripping) & `Int64` gain/loss math
/// - Consumables stable client `idempotency_key` across retries & clear on success/space switch
/// - Monthly Reconciliation `409 monthly_preview_changed` auto-refresh without blind resubmit & Space timezone month shifts
/// - Reimbursements `Int64` net/unpaid totals, stable payout `idempotency_key`, `409` conflict recovery, and frozen-credential 401/403/409 handling
@MainActor
final class PR3BModulesRegressionTests: XCTestCase {
  private var tempDir: URL!

  private nonisolated static let spaceA = TestFixtures.sharedSpace
  private nonisolated static let spaceB = SpaceDTO(
    id: "spc_personal_02",
    kind: .personal,
    name: "个人账本",
    timezone: "Pacific/Honolulu",
    baseCurrency: "USD",
    baseCurrencyLocked: true,
    role: .owner
  )

  override func setUp() async throws {
    tempDir = try TestFixtures.makeTempDirectory(prefix: "pr3b-modules")
  }

  override func tearDown() async throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  private func makeAuthedEnv(
    clock: MutableClock = MutableClock(),
    handler: @escaping MockHTTPTransport.Handler
  ) async throws -> (
    auth: AuthSessionStore,
    api: LedgerAPIClient,
    snapshots: SnapshotStore,
    transport: MockHTTPTransport,
    clock: MutableClock
  ) {
    let transport = MockHTTPTransport { request in
      return try await handler(request)
    }
    let api = LedgerAPIClient(transport: transport)
    let snapshots = SnapshotStore(baseDirectory: tempDir.appendingPathComponent("snapshots", isDirectory: true))
    let outbox = OfflineOutboxStore(baseDirectory: tempDir.appendingPathComponent("outbox", isDirectory: true))
    let quickLook = QuickLookTempStore(baseDirectory: tempDir.appendingPathComponent("ql", isDirectory: true))
    let auth = AuthSessionStore(
      api: api,
      credentialStore: InMemorySessionStore(),
      snapshotStore: snapshots,
      outboxStore: outbox,
      quickLookStore: quickLook,
      initialLastOrigin: TestFixtures.originA,
      clock: clock.provider()
    )
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
        now: clock.now,
        spaces: [Self.spaceA, Self.spaceB]
      )
    )
    XCTAssertTrue(auth.isAuthenticated)
    transport.clearRecordedRequests()
    return (auth, api, snapshots, transport, clock)
  }

  // MARK: - 1. Review Queue: 409 conflict auto-refresh, batch funding & cross-space isolation

  func testReviewQueue409ConflictRefreshesWithoutSilentOverwriteAndBatchFunding() async throws {
    let confirmAttempt = LockedBox<Int>(0)
    let queueJSON: @Sendable (String, Int) -> String = { spaceID, version in
      """
      {
        "space_id": "\(spaceID)",
        "base_currency": "CNY",
        "timezone": "Asia/Shanghai",
        "total_count": 1,
        "counts": {
          "order_items": 0, "payments": 1, "reimbursements": 0, "refunds": 0, "incomes": 0, "source_conflicts": 0
        },
        "order_items": [],
        "payments": [{
          "payment_id": "pay_01",
          "version": \(version),
          "paid_on": "2026-12-20",
          "paid_at": "2026-12-20T08:00:00Z",
          "funding_account_id": null,
          "funding_account_name": null,
          "channel_account_id": "ch_wx",
          "channel_account_name": "微信零钱",
          "external_payment_no": null,
          "currency": "CNY",
          "base_currency": "CNY",
          "amount_cents": 6800,
          "base_amount_cents": 6800,
          "platform_discount_cents": 0,
          "platform_fee_cents": 0,
          "expected_payment_cents": 6800,
          "items_allocated_payment_cents": 6800,
          "items_allocated_base_cents": 6800,
          "payment_diff_cents": 0,
          "base_diff_cents": 0,
          "expected_payment_diff_cents": 0,
          "order_count": 1,
          "estimated_item_count": 0,
          "frozen_item_count": 0,
          "can_confirm_reconciled": false,
          "reconcile_status": "needs_review",
          "reconcile_note": null,
          "reasons": ["missing_funding_account"],
          "reason_labels": ["缺少资金账户"],
          "items": []
        }],
        "reimbursements": [],
        "refunds": [],
        "incomes": [],
        "source_conflicts": []
      }
      """
    }

    let env = try await makeAuthedEnv { request in
      let path = request.url.path
      if path == "/api/spaces/spc_household_01/review-queue" && request.method == "GET" {
        let ver = confirmAttempt.value == 0 ? 1 : 2
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/json"], body: Data(queueJSON("spc_household_01", ver).utf8))
      }
      if path == "/api/spaces/spc_household_01/review-queue/confirm" && request.method == "POST" {
        let attempt = confirmAttempt.withLock { count -> Int in
          count += 1
          return count
        }
        if attempt == 1 {
          return try TestFixtures.problemResponse(status: 409, code: "review_write_conflict")
        }
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/json"], body: Data("{\"ok\":true}".utf8))
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = ReviewQueueStore(authStore: env.auth, api: env.api)
    await store.refresh()
    XCTAssertEqual(store.totalCount, 1)
    let payment = try XCTUnwrap(store.payments.first)
    store.togglePaymentSelection(payment)
    XCTAssertEqual(store.selectedPaymentIDs, ["pay_01"])

    let scope = try XCTUnwrap(env.auth.currentScope)
    // First submit hits 409 -> must NOT log out, must set conflictNotice, clear selection, and auto-refresh to v2!
    let firstOK = await store.batchFundPayments(
      rows: [PaymentRowVersionRef(id: "pay_01", version: 1)],
      accountID: "acct_demo_01",
      remember: true,
      boundScope: scope,
      boundSpaceID: Self.spaceA.id
    )
    XCTAssertFalse(firstOK)
    XCTAssertTrue(env.auth.isAuthenticated, "409 conflict must NEVER log out active session")
    XCTAssertNotNil(store.conflictNotice)
    XCTAssertTrue(store.selectedPaymentIDs.isEmpty)
    XCTAssertEqual(store.payments.first?.version, 2, "409 must refresh latest server version")

    // Second submit with refreshed v2 succeeds and carries `remember: true`
    let secondOK = await store.batchFundPayments(
      rows: [PaymentRowVersionRef(id: "pay_01", version: 2)],
      accountID: "acct_demo_01",
      remember: true,
      boundScope: scope,
      boundSpaceID: Self.spaceA.id
    )
    XCTAssertTrue(secondOK)
    let confirmBodies = env.transport.recordedRequests
      .filter { $0.url.path.hasSuffix("/review-queue/confirm") }
      .compactMap { $0.body.flatMap { String(data: $0, encoding: .utf8) } }
    XCTAssertEqual(confirmBodies.count, 2)
    XCTAssertTrue(confirmBodies[1].contains("\"remember\":true"))

    // Space switch synchronously wipes ReviewQueueStore
    await env.auth.selectSpace(Self.spaceB.id)
    XCTAssertNil(store.queue)
    XCTAssertEqual(store.totalCount, 0)
  }

  // MARK: - 2. Fixed Assets: strict payload encoding, Int64 gain/loss math & cross-space isolation

  func testFixedAssetRequestEncodingAndInt64Math() throws {
    // 1) Create with unknown cost MUST explicitly encode `"original_cost_cents": null`
    let createUnknown = CreateFixedAssetRequest(
      name: "家用显示器",
      category: "数码",
      originalCostCents: nil,
      purchasedOn: "2026-01-01"
    )
    let createJSON = try JSONSerialization.jsonObject(with: JSONEncoder().encode(createUnknown)) as? [String: Any]
    XCTAssertNotNil(createJSON)
    XCTAssertTrue(createJSON?.keys.contains("original_cost_cents") == true)
    XCTAssertTrue(createJSON?["original_cost_cents"] is NSNull)

    // 2) Update on disposed asset MUST omit `status` when nil
    let updateDisposed = UpdateFixedAssetRequest(
      fixedAssetID: "ast_01",
      name: "旧笔记本",
      notes: "已归档",
      status: nil
    )
    let updateJSON = try JSONSerialization.jsonObject(with: JSONEncoder().encode(updateDisposed)) as? [String: Any]
    XCTAssertFalse(updateJSON?.keys.contains("status") == true)

    // 3) Dispose as `scrapped` MUST omit sold-only keys (`disposal_proceeds_cents`, `record_income`, etc.)
    let disposeScrapped = DisposeFixedAssetRequest(
      fixedAssetID: "ast_01",
      status: .scrapped,
      disposedOn: "2026-12-30",
      disposalProceedsCents: 99900,
      recordIncome: true,
      destinationAccountID: "acct_01",
      categoryID: "cat_inc_01"
    )
    let scrappedJSON = try JSONSerialization.jsonObject(with: JSONEncoder().encode(disposeScrapped)) as? [String: Any]
    XCTAssertEqual(scrappedJSON?["status"] as? String, "scrapped")
    XCTAssertFalse(scrappedJSON?.keys.contains("disposal_proceeds_cents") == true)
    XCTAssertFalse(scrappedJSON?.keys.contains("record_income") == true)
    XCTAssertFalse(scrappedJSON?.keys.contains("destination_account_id") == true)
    XCTAssertFalse(scrappedJSON?.keys.contains("category_id") == true)

    // 4) Pure Int64 net cost & disposal gain/loss math
    let asset = FixedAssetDTO(
      id: "ast_02",
      spaceID: Self.spaceA.id,
      name: "降噪耳机",
      status: .sold,
      originalCostCents: 200_000,
      refundedCents: 10_000,
      purchasedOn: "2026-01-01",
      disposedOn: "2026-12-30",
      disposalProceedsCents: 120_000,
      holdingDays: 364,
      netCostCents: 190_000,
      dailyCostCents: 522,
      warrantyStatus: .covered
    )
    XCTAssertEqual(asset.projectedNetGainLossCents(proceedsCents: asset.disposalProceedsCents), -70_000)
  }

  func testFixedAssetsCrossSpaceCancellationBlocksStaleResponse() async throws {
    let gate = LockedBox<CheckedContinuation<Void, Never>?>(nil)
    let env = try await makeAuthedEnv { request in
      if request.url.path == "/api/spaces/spc_household_01/fixed-assets" {
        await withCheckedContinuation { cont in
          gate.withLock { $0 = cont }
        }
        let body = """
        {"space_id":"spc_household_01","today":"2026-12-30","assets":[{"id":"ast_a","space_id":"spc_household_01","name":"Space A 资产","status":"active","refunded_cents":0,"purchased_on":"2026-01-01","disposal_proceeds_cents":0,"holding_days":10,"warranty_status":"unknown"}],"summary":{"active_count":1,"net_cost_cents":null,"daily_cost_cents":null,"unknown_count":1,"expiring_count":0}}
        """
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/json"], body: Data(body.utf8))
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = FixedAssetsStore(authStore: env.auth, api: env.api, snapshotStore: env.snapshots, clock: env.clock.provider())
    let loadTask = Task { @MainActor in
      await store.refresh()
    }
    for _ in 0..<200 {
      if gate.value != nil { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    XCTAssertNotNil(gate.value, "Expected FixedAssets GET request to reach transport")

    // Switch to Space B while Space A request is still in-flight!
    await env.auth.selectSpace(Self.spaceB.id)
    gate.withLock { cont in
      cont?.resume()
      cont = nil
    }
    await loadTask.value

    // Space A asset MUST NEVER leak into Space B UI state!
    XCTAssertTrue(store.assets.isEmpty)
  }

  // MARK: - 3. Consumables: stable idempotency_key across retries & space-switch wipe

  func testConsumablesStableIdempotencyKeyAcrossTransientRetries() async throws {
    let attempt = LockedBox<Int>(0)
    let env = try await makeAuthedEnv { request in
      if request.url.path == "/api/spaces/spc_household_01/consumables" && request.method == "POST" {
        let count = attempt.withLock { n -> Int in
          n += 1
          return n
        }
        if count == 1 {
          return try TestFixtures.problemResponse(status: 503, code: "service_unavailable")
        }
        return HTTPResponse(
          statusCode: 200,
          headers: ["Content-Type": "application/json"],
          body: Data("{\"consumable_id\":\"con_01\",\"unopened_stock\":3,\"status\":\"active\"}".utf8)
        )
      }
      if request.url.path == "/api/spaces/spc_household_01/consumables/con_01" && request.method == "GET" {
        return HTTPResponse(
          statusCode: 200,
          headers: ["Content-Type": "application/json"],
          body: Data("{\"consumable\":{\"id\":\"con_01\",\"space_id\":\"spc_household_01\",\"name\":\"示例咖啡豆\",\"status\":\"active\",\"unopened_stock\":3,\"low_stock_threshold\":1,\"in_use\":false,\"low_stock\":false,\"completed_cycles\":0},\"logs\":[]}".utf8)
        )
      }
      if request.url.path == "/api/spaces/spc_household_01/consumables" && request.method == "GET" {
        return HTTPResponse(
          statusCode: 200,
          headers: ["Content-Type": "application/json"],
          body: Data("{\"today\":\"2026-12-30\",\"space_id\":\"spc_household_01\",\"consumables\":[],\"unclaimed\":[],\"summary\":{\"active_count\":0,\"in_use_count\":0,\"due_soon_count\":0,\"low_stock_count\":0,\"unclaimed_count\":0}}".utf8)
        )
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = ConsumablesStore(authStore: env.auth, api: env.api, snapshotStore: env.snapshots, clock: env.clock.provider())
    let scope = try XCTUnwrap(env.auth.currentScope)

    // Attempt 1 fails with transient 503 -> key MUST be preserved
    let firstOK = await store.restock(consumableID: "con_01", quantity: 3, boundScope: scope, boundSpaceID: Self.spaceA.id)
    XCTAssertFalse(firstOK)
    XCTAssertEqual(store.pendingKeyCount(), 1)

    // Attempt 2 retries -> MUST send the EXACT SAME `idempotency_key` in JSON body!
    let secondOK = await store.restock(consumableID: "con_01", quantity: 3, boundScope: scope, boundSpaceID: Self.spaceA.id)
    XCTAssertTrue(secondOK)
    XCTAssertEqual(store.pendingKeyCount(), 0, "Pending idempotency key must clear after 200 success")

    // Attempt 3 (new restock) -> MUST get a NEW idempotency_key!
    let thirdOK = await store.restock(consumableID: "con_01", quantity: 3, boundScope: scope, boundSpaceID: Self.spaceA.id)
    XCTAssertTrue(thirdOK)

    let postKeys: [String] = env.transport.recordedRequests
      .filter { $0.method == "POST" && $0.url.path.hasSuffix("/consumables") }
      .compactMap { req in
        guard let body = req.body,
              let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
        else { return nil }
        return obj["idempotency_key"] as? String
      }

    XCTAssertEqual(postKeys.count, 3)
    XCTAssertEqual(postKeys[0], postKeys[1], "Retry after 503 MUST reuse exact same idempotency_key")
    XCTAssertNotEqual(postKeys[1], postKeys[2], "Fresh operation after 200 MUST allocate a new idempotency_key")

    // Space switch preserves pending key partitioned by `(SubjectPartition, spaceID)` (P1-3), logout clears it
    _ = store.stableIdempotencyKey(partition: scope.partition, spaceID: Self.spaceA.id, consumableKey: "restock:con_99:1")
    XCTAssertEqual(store.pendingKeyCount(partition: scope.partition, spaceID: Self.spaceA.id), 1)
    await env.auth.selectSpace(Self.spaceB.id)
    XCTAssertEqual(store.pendingKeyCount(partition: scope.partition, spaceID: Self.spaceA.id), 1)
    store.resetInMemoryState(clearPendingKeys: true)
    XCTAssertEqual(store.pendingKeyCount(), 0)
  }

  // MARK: - 4. Monthly Reconciliation: 409 monthly_preview_changed auto-refresh & never blindly resubmits

  func testMonthly409PreviewChangedAutoRefreshesAndNeverBlindlyResubmits() async throws {
    let previewCall = LockedBox<Int>(0)
    let makePreview: @Sendable (String, Int64) -> MonthlyPreviewResponse = { hash, expense in
      MonthlyPreviewResponse(
        before: nil,
        after: MonthlyReportDTO(
          spaceID: "spc_household_01",
          month: "2026-12",
          baseCurrency: "CNY",
          totalNetExpenseBaseCents: expense,
          totalIncomeBaseCents: 1_500_000,
          walletCovered: true,
          pending: false,
          bankBalanced: true
        ),
        previewHash: hash,
        expenseDeltaBaseCents: nil
      )
    }

    let env = try await makeAuthedEnv { request in
      let path = request.url.path
      if path == "/api/spaces/spc_household_01/monthly/2026-12/evidence-draft" && request.method == "GET" {
        return try TestFixtures.jsonResponse(MonthlyEvidenceDraftResponse(spaceID: "spc_household_01", month: "2026-12", draft: nil))
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-12/preview" && request.method == "POST" {
        let idx = previewCall.withLock { n -> Int in
          n += 1
          return n
        }
        return try TestFixtures.jsonResponse(
          idx == 1 ? makePreview("hash_v1_stale", 320_000) : makePreview("hash_v2_fresh", 358_500)
        )
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-12" && request.method == "GET" {
        return try TestFixtures.jsonResponse(MonthlyHistoryResponse(versions: []))
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-12/confirm" && request.method == "POST" {
        return try TestFixtures.problemResponse(status: 409, code: "monthly_preview_changed")
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = MonthlyStore(authStore: env.auth, api: env.api, clock: env.clock.provider())
    store.selectedMonth = "2026-12"
    await store.loadCurrentMonth()
    XCTAssertEqual(store.preview?.previewHash, "hash_v1_stale")
    XCTAssertEqual(store.preview?.after.totalNetExpenseBaseCents, 320_000)

    store.userConfirmedReview = true
    let scope = try XCTUnwrap(env.auth.currentScope)
    let confirmed = await store.confirmCurrentPreview(boundScope: scope, boundSpaceID: Self.spaceA.id)

    XCTAssertNil(confirmed)
    XCTAssertTrue(env.auth.isAuthenticated, "409 monthly_preview_changed must NEVER log out")
    XCTAssertFalse(store.userConfirmedReview, "User must explicitly re-confirm after diff refresh")
    XCTAssertNotNil(store.previewChangedNotice)
    XCTAssertEqual(store.preview?.previewHash, "hash_v2_fresh", "Store must auto-fetch latest preview")
    XCTAssertEqual(store.preview?.after.totalNetExpenseBaseCents, 358_500)

    let confirmRequests = env.transport.recordedRequests.filter { $0.url.path.hasSuffix("/confirm") }
    XCTAssertEqual(confirmRequests.count, 1, "CRITICAL: Must NEVER blindly resubmit /confirm after 409 monthly_preview_changed!")
  }

  func testMonthlySpaceTimezoneMonthCalculation() {
    // 2026-12-01T02:00:00Z -> Asia/Shanghai is 2026-12-01 10:00 (2026-12), Pacific/Honolulu (UTC-10) is 2026-11-30 16:00 (2026-11)!
    let utcDate = SpaceDateHelper.parseISO8601("2026-12-01T02:00:00Z")!
    XCTAssertEqual(SpaceDateHelper.currentMonth(now: utcDate, timezoneIdentifier: "Asia/Shanghai"), "2026-12")
    XCTAssertEqual(SpaceDateHelper.currentMonth(now: utcDate, timezoneIdentifier: "Pacific/Honolulu"), "2026-11")
    XCTAssertEqual(SpaceDateHelper.shiftMonthString("2026-01", delta: -1), "2025-12")
    XCTAssertEqual(SpaceDateHelper.shiftMonthString("2026-12", delta: 1), "2027-01")
  }

  // MARK: - 5. Reimbursements: Int64 math, stable payout idempotency_key, 409 conflict & 401/403 guard

  func testReimbursementsIdempotentPayoutAnd409ConflictAndIsolation() async throws {
    let payoutAttempt = LockedBox<Int>(0)
    let sampleReimb = ReimbursementDTO(
      id: "rmb_01",
      spaceID: Self.spaceA.id,
      claimantUserID: "usr_alice",
      claimantDisplayName: "Alice",
      title: "12月差旅报销",
      status: .submitted,
      version: 3,
      totalClaimedBaseCents: 180_000,
      totalReimbursedBaseCents: 50_000,
      totalReturnedBaseCents: 10_000,
      totalUnpaidBaseCents: 130_000
    )
    XCTAssertEqual(sampleReimb.netReimbursedBaseCents, 40_000)

    let env = try await makeAuthedEnv { request in
      let path = request.url.path
      if path == "/api/spaces/spc_household_01/reimbursements" && request.method == "GET" {
        return try TestFixtures.jsonResponse(
          ListReimbursementsResponse(
            spaceID: "spc_household_01",
            baseCurrency: "CNY",
            timezone: "Asia/Shanghai",
            totalCount: 1,
            limit: 100,
            offset: 0,
            hasMore: false,
            reimbursements: [sampleReimb]
          )
        )
      }
      if path == "/api/spaces/spc_household_01/reimbursements/rmb_01" && request.method == "GET" {
        return try TestFixtures.jsonResponse(
          ReimbursementDetailResponse(spaceID: "spc_household_01", reimbursement: sampleReimb)
        )
      }
      if path == "/api/spaces/spc_household_01/reimbursements/rmb_01/payouts" && request.method == "POST" {
        let count = payoutAttempt.withLock { n -> Int in
          n += 1
          return n
        }
        if count == 1 {
          return try TestFixtures.problemResponse(status: 502, code: "bad_gateway")
        }
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/json"], body: Data("{\"ok\":true}".utf8))
      }
      if path == "/api/spaces/spc_household_01/reimbursements/rmb_01/cancel" && request.method == "POST" {
        return try TestFixtures.problemResponse(status: 409, code: "reimbursement_write_conflict")
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = ReimbursementsStore(authStore: env.auth, api: env.api)
    await store.refresh()
    XCTAssertEqual(store.totalUnpaidBaseCents, 130_000)
    XCTAssertEqual(store.totalReimbursedNetBaseCents, 40_000)

    let scope = try XCTUnwrap(env.auth.currentScope)
    // Payout attempt 1 gets 502, attempt 2 succeeds -> MUST carry identical idempotency_key in header & body!
    let p1 = await store.recordPayout(
      reimbursementID: "rmb_01",
      orderItemID: nil,
      payoutBaseCents: nil,
      reimbursedAccountID: "acct_demo_01",
      paidOn: "2026-12-30",
      note: nil,
      expectedVersion: 3,
      boundScope: scope,
      boundSpaceID: Self.spaceA.id
    )
    XCTAssertFalse(p1)
    let p2 = await store.recordPayout(
      reimbursementID: "rmb_01",
      orderItemID: nil,
      payoutBaseCents: nil,
      reimbursedAccountID: "acct_demo_01",
      paidOn: "2026-12-30",
      note: nil,
      expectedVersion: 3,
      boundScope: scope,
      boundSpaceID: Self.spaceA.id
    )
    XCTAssertTrue(p2)

    let payoutReqs = env.transport.recordedRequests.filter { $0.url.path.hasSuffix("/payouts") }
    XCTAssertEqual(payoutReqs.count, 2)
    let key1 = payoutReqs[0].headers["Idempotency-Key"]
    let key2 = payoutReqs[1].headers["Idempotency-Key"]
    XCTAssertNotNil(key1)
    XCTAssertEqual(key1, key2, "Payout retry after 502 MUST keep identical Idempotency-Key")

    // 409 conflict on cancel sets conflictNotice & keeps session alive
    let cancelled = await store.cancel(
      reimbursementID: "rmb_01",
      expectedVersion: 3,
      boundScope: scope,
      boundSpaceID: Self.spaceA.id
    )
    XCTAssertNil(cancelled)
    XCTAssertTrue(env.auth.isAuthenticated)
    XCTAssertNotNil(store.conflictNotice)

    // Space switch synchronously wipes reimbursements state
    await env.auth.selectSpace(Self.spaceB.id)
    XCTAssertTrue(store.reimbursements.isEmpty)
    XCTAssertNil(store.selectedDetail)
  }

  // MARK: - 6. Red-Team C1/C2: 403 reauth_required never logs out; stale-gen 401 never evicts new session

  func testPR3BStores403AndStaleGen401NeverEvictActiveSession() async throws {
    let statusToReturn = LockedBox<Int>(403)
    let codeToReturn = LockedBox<String>("reauth_required")
    let gate = LockedBox<CheckedContinuation<Void, Never>?>(nil)

    let env = try await makeAuthedEnv { request in
      if request.url.path.hasSuffix("/reimbursements") {
        let code = statusToReturn.value
        if code == 401 {
          await withCheckedContinuation { cont in
            gate.withLock { $0 = cont }
          }
          return try TestFixtures.problemResponse(status: 401, code: "unauthorized")
        }
        return try TestFixtures.problemResponse(status: code, code: codeToReturn.value)
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = ReimbursementsStore(authStore: env.auth, api: env.api)

    // 1) 403 reauth_required must NOT invalidate active session
    await store.refresh()
    XCTAssertTrue(env.auth.isAuthenticated, "403 reauth_required must never evict session")
    XCTAssertNotNil(store.errorMessage)

    // 2) Stale-gen 401 arriving after re-login as User B must NEVER evict User B!
    statusToReturn.withLock { $0 = 401 }
    let staleTask = Task { @MainActor in
      await store.refresh()
    }
    for _ in 0..<200 {
      if gate.value != nil { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    XCTAssertNotNil(gate.value)

    // Switch to User B (increments sessionGen) before the 401 returns
    try await env.auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_bob",
        displayName: "Bob",
        token: "ldg_app_DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD",
        now: env.clock.now,
        spaces: [Self.spaceB]
      )
    )
    XCTAssertEqual(env.auth.activeSession?.user.id, "usr_bob")

    gate.withLock { cont in
      cont?.resume()
      cont = nil
    }
    await staleTask.value

    // User B remains authenticated!
    XCTAssertTrue(env.auth.isAuthenticated, "Stale-gen 401 from User A must NEVER log out User B")
    XCTAssertEqual(env.auth.activeSession?.user.id, "usr_bob")
  }
}
