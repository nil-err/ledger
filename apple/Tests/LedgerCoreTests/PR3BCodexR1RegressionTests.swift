import XCTest

/// Targeted regression suite verifying all 8 Codex R1 blind-review fixes (P0-1..4 & P1-1..4):
/// - P0-1: Switching import batch when batch B fails clears batch A rows synchronously and disables/blocks commit
/// - P0-2: Switching monthly reconciliation month when new month fails clears old preview hash and blocks cross-month confirm
/// - P0-3: Monthly evidence draft GET failure is never treated as empty draft and blocks save until GET succeeds
/// - P0-4: Space switch / logout clears transient state, rejects cross-space async completion toast, and rejects stale context
/// - P1-1: Offline decrypt returns passwordless `preparedWallet`, wipes passwords on both success and failure, and builds draft with zero passwords
/// - P1-2: Late original file download after view disappear or privacy lock leaves zero QuickLook temp files on disk
/// - P1-3: Consumable pending `idempotency_key` survives space switch partitioned by `(SubjectPartition, spaceID)` and stale response cannot delete newer key
/// - P1-4: `BoundedFileReader` pre-checks size and streams with hard cap, rejecting oversized files without unbounded read
@MainActor
final class PR3BCodexR1RegressionTests: XCTestCase {
  private var tempDir: URL!

  private nonisolated static let spaceA = TestFixtures.sharedSpace
  private nonisolated static let spaceB = SpaceDTO(
    id: "spc_personal_02",
    kind: .personal,
    name: "个人账本",
    timezone: "Asia/Shanghai",
    baseCurrency: "CNY",
    baseCurrencyLocked: true,
    role: .owner
  )

  override func setUp() async throws {
    tempDir = try TestFixtures.makeTempDirectory(prefix: "pr3b-r1-reg")
  }

  override func tearDown() async throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  private func makeEnv(
    handler: @escaping MockHTTPTransport.Handler
  ) async throws -> (
    auth: AuthSessionStore,
    api: LedgerAPIClient,
    snapshots: SnapshotStore,
    quickLook: QuickLookTempStore,
    transport: MockHTTPTransport,
    clock: MutableClock
  ) {
    let clock = MutableClock()
    let transport = MockHTTPTransport(handler: handler)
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
        token: "ldg_app_EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE",
        now: clock.now,
        spaces: [Self.spaceA, Self.spaceB]
      )
    )
    transport.clearRecordedRequests()
    return (auth, api, snapshots, quickLook, transport, clock)
  }

  // MARK: - P0-1: Import batch switch failure clears old batch rows and blocks commit

  func testP0_1_SwitchImportBatchFailureClearsOldRecordsAndBlocksCommit() async throws {
    let batchAJSON = """
    {
      "id": "imp_batch_a", "space_id": "spc_household_01", "source_platform": "alipay",
      "source_layer": "payer_channel", "filename": "a.csv", "status": "draft", "version": 1,
      "row_count": 1, "processed_count": 0, "chunk_count": 1, "enriched_count": 0,
      "ignored_count": 0, "conflict_count": 0, "needs_review_count": 0,
      "summary_json": "{\\"expected_chunks\\":1,\\"original_size\\":128}"
    }
    """
    let recordsAJSON = """
    {
      "space_id": "spc_household_01", "limit": 50, "offset": 0, "total_count": 1,
      "source_records": [{
        "id": "rec_a_1", "import_batch_id": "imp_batch_a", "source_platform": "alipay",
        "source_layer": "payer_channel", "source_row_key": "k1", "currency": "CNY",
        "amount_cents": 3850, "occurred_on": "2026-12-01", "direction": "expense",
        "counterparty_name": "批A示例咖啡", "disposition": "pending", "version": 1
      }]
    }
    """

    let env = try await makeEnv { request in
      let path = request.url.path
      if path.hasSuffix("/import-batches/imp_batch_a") {
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/json"], body: Data(batchAJSON.utf8))
      }
      if path.hasSuffix("/import-batches/imp_batch_a/records") {
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/json"], body: Data(recordsAJSON.utf8))
      }
      if path.contains("/import-batches/imp_batch_b") {
        return try TestFixtures.problemResponse(status: 503, code: "service_unavailable")
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = ImportStore(authStore: env.auth, api: env.api)
    let scope = try XCTUnwrap(env.auth.currentScope)

    // 1. Load batch A successfully
    await store.loadBatchDetail(batchID: "imp_batch_a")
    XCTAssertTrue(store.isDetailLoaded(for: "imp_batch_a", scope: scope, spaceID: Self.spaceA.id))
    XCTAssertEqual(store.selectedBatchRecords.count, 1)
    XCTAssertEqual(store.selectedBatchRecords.first?.counterpartyName, "批A示例咖啡")

    // 2. Switch to batch B whose GET fails with 503 -> MUST clear batch A records & forbid commit!
    await store.loadBatchDetail(batchID: "imp_batch_b")
    XCTAssertNil(store.selectedBatch)
    XCTAssertTrue(store.selectedBatchRecords.isEmpty, "Failed batch B load must synchronously clear batch A rows")
    XCTAssertEqual(store.recordsTotalCount, 0)
    XCTAssertTrue(store.detailLoadFailed)
    XCTAssertFalse(store.isDetailLoaded(for: "imp_batch_b", scope: scope, spaceID: Self.spaceA.id))
    XCTAssertFalse(store.isDetailLoaded(for: "imp_batch_a", scope: scope, spaceID: Self.spaceA.id))

    // 3. Attempting to commit batch B MUST be blocked with zero network /commit calls!
    let committed = await store.commitBatch(batchID: "imp_batch_b", boundScope: scope, boundSpaceID: Self.spaceA.id)
    XCTAssertNil(committed)
    XCTAssertFalse(env.transport.recordedRequests.contains(where: { $0.url.path.hasSuffix("/commit") }))
  }

  // MARK: - P0-2: Month switch failure clears old preview hash and blocks cross-month confirm

  func testP0_2_SwitchMonthFailureClearsOldPreviewHashAndBlocksCrossMonthConfirm() async throws {
    let previewDec = MonthlyPreviewResponse(
      before: nil,
      after: MonthlyReportDTO(
        spaceID: "spc_household_01",
        month: "2026-12",
        baseCurrency: "CNY",
        totalNetExpenseBaseCents: 250_000,
        totalIncomeBaseCents: 1_000_000,
        walletCovered: true,
        pending: false,
        bankBalanced: true
      ),
      previewHash: "hash_2026_12_valid",
      expenseDeltaBaseCents: nil
    )

    let env = try await makeEnv { request in
      let path = request.url.path
      if path == "/api/spaces/spc_household_01/monthly/2026-12/evidence-draft" {
        return try TestFixtures.jsonResponse(MonthlyEvidenceDraftResponse(spaceID: "spc_household_01", month: "2026-12", draft: nil))
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-12/preview" {
        return try TestFixtures.jsonResponse(previewDec)
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-12" {
        return try TestFixtures.jsonResponse(MonthlyHistoryResponse(versions: []))
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-11/evidence-draft" {
        return try TestFixtures.jsonResponse(MonthlyEvidenceDraftResponse(spaceID: "spc_household_01", month: "2026-11", draft: nil))
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-11/preview" {
        return try TestFixtures.problemResponse(status: 503, code: "service_unavailable")
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = MonthlyStore(authStore: env.auth, api: env.api, clock: env.clock.provider())
    store.selectedMonth = "2026-12"
    await store.loadCurrentMonth()
    XCTAssertEqual(store.boundPreview?.month, "2026-12")
    XCTAssertEqual(store.boundPreview?.previewHash, "hash_2026_12_valid")
    XCTAssertTrue(store.isConfirmableForCurrentMonth)

    // Switch to 2026-11 where preview fails -> 2026-12 hash MUST be gone & confirm MUST be refused!
    await store.shiftMonth(delta: -1)
    XCTAssertEqual(store.selectedMonth, "2026-11")
    XCTAssertNil(store.boundPreview)
    XCTAssertNil(store.preview)
    XCTAssertFalse(store.isConfirmableForCurrentMonth)

    let scope = try XCTUnwrap(env.auth.currentScope)
    let crossAttempt1 = await store.confirmCurrentPreview(boundScope: scope, boundSpaceID: Self.spaceA.id, expectedMonth: "2026-11")
    let crossAttempt2 = await store.confirmCurrentPreview(boundScope: scope, boundSpaceID: Self.spaceA.id, expectedMonth: "2026-12")
    XCTAssertNil(crossAttempt1)
    XCTAssertNil(crossAttempt2)
    XCTAssertFalse(env.transport.recordedRequests.contains(where: { $0.url.path.hasSuffix("/confirm") }))
  }

  // MARK: - P0-3: Monthly evidence draft GET failure blocks save until explicit GET success

  func testP0_3_MonthlyEvidenceDraftGetFailureBlocksSaveUntilExplicitSuccess() async throws {
    let shouldFailDraftGet = LockedBox<Bool>(true)
    let env = try await makeEnv { request in
      let path = request.url.path
      if path == "/api/spaces/spc_household_01/monthly/2026-12/evidence-draft" && request.method == "GET" {
        if shouldFailDraftGet.value {
          return try TestFixtures.problemResponse(status: 503, code: "service_unavailable")
        }
        return try TestFixtures.jsonResponse(MonthlyEvidenceDraftResponse(spaceID: "spc_household_01", month: "2026-12", draft: nil))
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-12/evidence-draft" && request.method == "POST" {
        return try TestFixtures.jsonResponse(
          MonthlyEvidenceDraftResponse(
            spaceID: "spc_household_01",
            month: "2026-12",
            draft: MonthlyEvidenceDraftDTO(
              spaceID: "spc_household_01",
              month: "2026-12",
              sources: [],
              statements: [],
              updatedByUserID: "usr_alice",
              createdAt: "2026-12-30T00:00:00Z",
              updatedAt: "2026-12-30T00:00:00Z"
            )
          )
        )
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-12/preview" {
        return try TestFixtures.jsonResponse(
          MonthlyPreviewResponse(
            before: nil,
            after: MonthlyReportDTO(
              spaceID: "spc_household_01",
              month: "2026-12",
              baseCurrency: "CNY",
              totalNetExpenseBaseCents: 10_000,
              totalIncomeBaseCents: 0,
              walletCovered: true,
              pending: false,
              bankBalanced: true
            ),
            previewHash: "hash_fresh",
            expenseDeltaBaseCents: nil
          )
        )
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-12" {
        return try TestFixtures.jsonResponse(MonthlyHistoryResponse(versions: []))
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = MonthlyStore(authStore: env.auth, api: env.api, clock: env.clock.provider())
    store.selectedMonth = "2026-12"
    await store.loadCurrentMonth()

    // GET failed -> MUST NOT be treated as empty draft; saving MUST be rejected with ZERO POST calls!
    XCTAssertFalse(store.evidenceDraftLoadState.isLoaded)
    XCTAssertNotNil(store.evidenceDraftLoadState.failureReason)
    XCTAssertNil(store.preview)

    let scope = try XCTUnwrap(env.auth.currentScope)
    let savedWhileFailed = await store.saveEvidenceDraft(
      sources: [],
      statements: [],
      boundScope: scope,
      boundSpaceID: Self.spaceA.id,
      expectedMonth: "2026-12"
    )
    XCTAssertFalse(savedWhileFailed)
    XCTAssertFalse(
      env.transport.recordedRequests.contains(where: { $0.method == "POST" && $0.url.path.hasSuffix("/evidence-draft") }),
      "Must NEVER POST evidence draft after GET failed!"
    )

    // Retry succeeds with explicit `draft == nil` -> NOW saving is permitted
    shouldFailDraftGet.withLock { $0 = false }
    await store.loadCurrentMonth()
    XCTAssertTrue(store.evidenceDraftLoadState.isLoaded)
    XCTAssertNil(store.evidenceDraft)
    let savedAfterLoad = await store.saveEvidenceDraft(
      sources: [],
      statements: [],
      boundScope: scope,
      boundSpaceID: Self.spaceA.id,
      expectedMonth: "2026-12"
    )
    XCTAssertTrue(savedAfterLoad)
  }

  // MARK: - P0-4: Cross-space async completion returns false (blocks toast) & invalidates bound context

  func testP0_4_SpaceSwitchMidRestockReturnsFalseToPreventCrossSpaceToast() async throws {
    let gate = LockedBox<CheckedContinuation<Void, Never>?>(nil)
    let env = try await makeEnv { request in
      if request.url.path == "/api/spaces/spc_household_01/consumables" && request.method == "POST" {
        await withCheckedContinuation { cont in
          gate.withLock { $0 = cont }
        }
        return HTTPResponse(
          statusCode: 200,
          headers: ["Content-Type": "application/json"],
          body: Data("{\"consumable_id\":\"con_01\",\"unopened_stock\":4,\"status\":\"active\"}".utf8)
        )
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = ConsumablesStore(authStore: env.auth, api: env.api, snapshotStore: env.snapshots, clock: env.clock.provider())
    let scopeA = try XCTUnwrap(env.auth.currentScope)
    let boundCtxA = BoundStatementImportContext(expectedScope: scopeA, spaceID: Self.spaceA.id)
    XCTAssertTrue(boundCtxA.isValid(in: env.auth))

    let restockTask = Task { @MainActor in
      await store.restock(consumableID: "con_01", quantity: 2, boundScope: scopeA, boundSpaceID: Self.spaceA.id)
    }
    for _ in 0..<200 {
      if gate.value != nil { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    XCTAssertNotNil(gate.value)

    // Switch to Space B while Space A restock is in flight!
    await env.auth.selectSpace(Self.spaceB.id)
    XCTAssertFalse(boundCtxA.isValid(in: env.auth), "Bound Space A context must immediately invalidate on space switch")

    gate.withLock { cont in
      cont?.resume()
      cont = nil
    }
    let ok = await restockTask.value
    XCTAssertFalse(ok, "Restock completing after switching to Space B must return false so UI never pops Space A toast!")
  }

  // MARK: - P1-1: Offline decrypt yields passwordless preparedWallet & builds draft after password wipe

  func testP1_1_OfflineDecryptPreparedWalletBuildsDraftWithZeroPasswordsAfterWipe() async throws {
    let bridge = StatementEngineBridge()
    let header = "交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注"
    let row = "\"2026-12-10 12:30:00\",\"餐饮美食\",\"测试面馆\",\"/\",\"牛肉面\",\"支出\",\"28.00\",\"余额宝\",\"交易成功\",\"20261210000000000001\",\"M001\",\"\""
    let csvData = Data("支付宝合成示例\r\n\(header)\r\n\(row)\r\n".utf8)

    var passwords = StatementPasswordBuffer(zipPassword: "TempZip#123", xlsxPassword: "TempXlsx#456")
    let inspect = try await bridge.inspectFile(
      filename: "alipay_p1_1.csv",
      data: csvData,
      kind: .wallet,
      zipPassword: passwords.zipPassword,
      xlsxPassword: passwords.xlsxPassword
    )
    // Unconditionally wipe immediately after inspect completes
    passwords.wipe()
    XCTAssertTrue(passwords.isEmpty)

    let prepared = try XCTUnwrap(inspect.preparedWallet, "Inspect must emit passwordless preparedWallet intermediate data")
    XCTAssertEqual(prepared.platform, "alipay")
    XCTAssertEqual(prepared.records.count, 1)

    // Subsequent draft plan build uses ONLY `preparedWallet` and passes ZERO passwords
    var accountMap: [String: String] = [:]
    for key in inspect.methodKeys { accountMap[key] = "acct_demo_01" }
    let built = try await bridge.buildWalletDraftPlan(
      filename: "alipay_p1_1.csv",
      data: csvData,
      origin: TestFixtures.originA,
      spaceID: Self.spaceA.id,
      mapping: WalletMappingInput(
        sourceAccountID: "alipay_demo",
        channelAccountID: "ch_alipay",
        accounts: accountMap
      ),
      preparedWallet: prepared,
      zipPassword: nil,
      xlsxPassword: nil
    )
    XCTAssertEqual(built.errors.count, 0)
    XCTAssertEqual(built.plan?.rowCount, 1)
    XCTAssertEqual(built.fileSha256, inspect.fileSha256)
  }

  // MARK: - P1-2: Late original download after disappear or privacy lock leaves zero QuickLook files

  func testP1_2_LateOriginalDownloadAfterDisappearOrLockLeavesZeroQuickLookFiles() async throws {
    let gate = LockedBox<CheckedContinuation<Void, Never>?>(nil)
    let env = try await makeEnv { request in
      if request.url.path.hasSuffix("/original") {
        await withCheckedContinuation { cont in
          gate.withLock { $0 = cont }
        }
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/octet-stream"], body: Data("synthetic-statement-bytes".utf8))
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = ImportStore(authStore: env.auth, api: env.api)
    let scope = try XCTUnwrap(env.auth.currentScope)
    let batch = try JSONDecoder().decode(
      ImportBatchDTO.self,
      from: Data("""
      {
        "id": "imp_ql_01", "space_id": "spc_household_01", "source_platform": "alipay",
        "source_layer": "payer_channel", "filename": "demo.csv", "status": "draft", "version": 1,
        "row_count": 1, "processed_count": 0, "chunk_count": 1, "enriched_count": 0,
        "ignored_count": 0, "conflict_count": 0, "needs_review_count": 0,
        "summary_json": "{\\"expected_chunks\\":1,\\"original_size\\":25}"
      }
      """.utf8)
    )

    // Scenario A: View disappears while download is in-flight
    let callerActive = LockedBox<Bool>(true)
    let downloadTask = Task { @MainActor in
      await store.prepareOriginalQuickLookURL(
        for: batch,
        boundScope: scope,
        boundSpaceID: Self.spaceA.id,
        isCallerActive: { callerActive.value }
      )
    }
    for _ in 0..<200 {
      if gate.value != nil { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    XCTAssertNotNil(gate.value)

    // Simulate `onDisappear` teardown BEFORE download resolves
    callerActive.withLock { $0 = false }
    store.cancelOriginalDownloadAndInvalidateQuickLook()
    gate.withLock { cont in
      cont?.resume()
      cont = nil
    }
    let urlA = await downloadTask.value
    XCTAssertNil(urlA)
    XCTAssertFalse(FileManager.default.fileExists(atPath: env.quickLook.baseDirectory.path))

    // Scenario B: Privacy lock activates mid-download
    callerActive.withLock { $0 = true }
    let downloadTaskB = Task { @MainActor in
      await store.prepareOriginalQuickLookURL(
        for: batch,
        boundScope: scope,
        boundSpaceID: Self.spaceA.id,
        isCallerActive: { callerActive.value }
      )
    }
    for _ in 0..<200 {
      if gate.value != nil { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    XCTAssertNotNil(gate.value)

    env.auth.handleIOSScenePhase(.background, privacyMaskEnabled: true, biometricLockEnabled: true, biometricTimeout: .immediate)
    store.cancelOriginalDownloadAndInvalidateQuickLook()
    gate.withLock { cont in
      cont?.resume()
      cont = nil
    }
    let urlB = await downloadTaskB.value
    XCTAssertNil(urlB)
    XCTAssertFalse(FileManager.default.fileExists(atPath: env.quickLook.baseDirectory.path))
  }

  // MARK: - P1-3: Consumable pending key survives space switch & stale response cannot delete newer key

  func testP1_3_ConsumablePendingKeySurvivesSpaceSwitchAndCompareAndDeleteProtectsNewerKey() async throws {
    let failFirst = LockedBox<Bool>(true)
    let staleGate = LockedBox<CheckedContinuation<Void, Never>?>(nil)
    let useGate = LockedBox<Bool>(false)

    let env = try await makeEnv { request in
      if request.url.path.hasSuffix("/consumables") && request.method == "POST" {
        if useGate.value {
          await withCheckedContinuation { cont in
            staleGate.withLock { $0 = cont }
          }
          return HTTPResponse(
            statusCode: 200,
            headers: ["Content-Type": "application/json"],
            body: Data("{\"consumable_id\":\"con_01\",\"unopened_stock\":5,\"status\":\"active\"}".utf8)
          )
        }
        if failFirst.value {
          failFirst.withLock { $0 = false }
          return try TestFixtures.problemResponse(status: 503, code: "service_unavailable")
        }
        return HTTPResponse(
          statusCode: 200,
          headers: ["Content-Type": "application/json"],
          body: Data("{\"consumable_id\":\"con_01\",\"unopened_stock\":5,\"status\":\"active\"}".utf8)
        )
      }
      if request.url.path.hasSuffix("/consumables") && request.method == "GET" {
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

    // 1. Weak-network 503 on Space A preserves pending key
    let firstOK = await store.restock(consumableID: "con_01", quantity: 2, boundScope: scope, boundSpaceID: Self.spaceA.id)
    XCTAssertFalse(firstOK)
    let keyAfterFail = store.stableIdempotencyKey(partition: scope.partition, spaceID: Self.spaceA.id, consumableKey: "restock:con_01:2")

    // 2. Switch Space A -> Space B -> Space A: pending key MUST survive space switch!
    await env.auth.selectSpace(Self.spaceB.id)
    XCTAssertEqual(store.pendingKeyCount(partition: scope.partition, spaceID: Self.spaceA.id), 1)
    await env.auth.selectSpace(Self.spaceA.id)

    let retryOK = await store.restock(consumableID: "con_01", quantity: 2, boundScope: scope, boundSpaceID: Self.spaceA.id)
    XCTAssertTrue(retryOK)
    let sentKeys: [String] = env.transport.recordedRequests
      .filter { $0.method == "POST" && $0.url.path.hasSuffix("/consumables") }
      .compactMap { req in
        guard let body = req.body,
              let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
        else { return nil }
        return obj["idempotency_key"] as? String
      }
    XCTAssertEqual(sentKeys.count, 2)
    XCTAssertEqual(sentKeys[0], keyAfterFail)
    XCTAssertEqual(sentKeys[1], keyAfterFail, "Retry after switching away and back MUST reuse exact pending key")

    // 3. Compare-and-delete: late response for `old_key_v1` MUST NOT delete newly stored `new_key_v2`!
    useGate.withLock { $0 = true }
    store.setPendingIdempotencyKey("old_key_v1", partition: scope.partition, spaceID: Self.spaceA.id, consumableKey: "restock:con_01:2")
    let staleReqTask = Task { @MainActor in
      await store.restock(
        consumableID: "con_01",
        quantity: 2,
        boundScope: scope,
        boundSpaceID: Self.spaceA.id,
        explicitIdempotencyKey: "old_key_v1"
      )
    }
    for _ in 0..<200 {
      if staleGate.value != nil { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    XCTAssertNotNil(staleGate.value)

    // Replace stored key with a newer key while stale request is still in flight
    store.setPendingIdempotencyKey("new_key_v2", partition: scope.partition, spaceID: Self.spaceA.id, consumableKey: "restock:con_01:2")
    staleGate.withLock { cont in
      cont?.resume()
      cont = nil
    }
    _ = await staleReqTask.value

    let remainingKey = store.stableIdempotencyKey(partition: scope.partition, spaceID: Self.spaceA.id, consumableKey: "restock:con_01:2")
    XCTAssertEqual(remainingKey, "new_key_v2", "Stale response for old_key_v1 MUST NOT delete newer key new_key_v2!")
  }

  // MARK: - P1-4: BoundedFileReader rejects oversized & empty files safely

  func testP1_4_BoundedFileReaderRejectsOversizedAndEmptyFiles() throws {
    let smallURL = tempDir.appendingPathComponent("small.bin")
    let smallBytes = Data(repeating: 0x41, count: 512)
    try smallBytes.write(to: smallURL)
    let readSmall = try BoundedFileReader.readData(at: smallURL, maxBytes: 1024)
    XCTAssertEqual(readSmall, smallBytes)

    let emptyURL = tempDir.appendingPathComponent("empty.bin")
    try Data().write(to: emptyURL)
    XCTAssertThrowsError(try BoundedFileReader.readData(at: emptyURL, maxBytes: 1024)) { error in
      XCTAssertEqual(error as? BoundedFileReadError, .emptyFile)
    }

    let oversizeURL = tempDir.appendingPathComponent("oversize.bin")
    try Data(repeating: 0x42, count: 350_000).write(to: oversizeURL)
    XCTAssertThrowsError(try BoundedFileReader.readData(at: oversizeURL, maxBytes: 300_000)) { error in
      XCTAssertEqual(error as? BoundedFileReadError, .fileTooLarge(limitBytes: 300_000))
    }
  }

  // MARK: - R2 P0: Switching incoming statement file rejects stale `prepared_wallet` (zero B-hash + A-rows mix)

  func testR2_P0_PreparedWalletRejectedWhenFileReplacedByNewIncomingFile() async throws {
    let header = "交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注"
    let csvA = Data("支付宝合成示例A\r\n\(header)\r\n\"2026-12-01 09:00:00\",\"餐饮美食\",\"咖啡店A\",\"/\",\"拿铁A\",\"支出\",\"38.50\",\"余额宝\",\"交易成功\",\"20261201000000000011\",\"MA01\",\"\"\r\n".utf8)
    let csvB = Data("支付宝合成示例B\r\n\(header)\r\n\"2026-12-02 10:00:00\",\"日用百货\",\"超市B\",\"/\",\"日用品B\",\"支出\",\"99.00\",\"余额宝\",\"交易成功\",\"20261202000000000022\",\"MB02\",\"\"\r\n".utf8)

    let env = try await makeEnv { _ in try TestFixtures.problemResponse(status: 404, code: "not_found") }
    let importStore = ImportStore(authStore: env.auth, api: env.api)
    let ctx = try XCTUnwrap(importStore.makeCurrentImportContext())

    // 1. Accept & inspect File A (3850 cents)
    let fileA = IncomingStatementFile(filename: "file_a.csv", data: csvA)
    XCTAssertTrue(importStore.acceptIncomingFile(fileA, context: ctx))
    let genAfterA = importStore.incomingFileGeneration

    let inspectA = try await importStore.engine.inspectFile(filename: fileA.filename, data: fileA.data, kind: .wallet)
    let preparedA = try XCTUnwrap(inspectA.preparedWallet)
    XCTAssertEqual(preparedA.sourceFileSHA256, fileA.sha256)
    XCTAssertEqual(inspectA.sampleRows.first?.amountCents, 3850)

    // 2. Replace incoming file via `onOpenURL` / second pick with File B (9900 cents)
    let fileB = IncomingStatementFile(filename: "file_b.csv", data: csvB)
    XCTAssertNotEqual(fileA.sha256, fileB.sha256)
    XCTAssertTrue(importStore.acceptIncomingFile(fileB, context: ctx))
    XCTAssertGreaterThan(importStore.incomingFileGeneration, genAfterA)
    XCTAssertEqual(importStore.pendingIncomingFile?.id, fileB.id)

    // 3. Reusing File A's `prepared_wallet` against File B bytes MUST fail (never pair B hash with A rows!)
    let mapping = WalletMappingInput(
      sourceAccountID: "alipay_demo",
      channelAccountID: "ch_alipay",
      accounts: ["余额宝": "acct_demo_01"]
    )
    do {
      _ = try await importStore.engine.buildWalletDraftPlan(
        filename: fileB.filename,
        data: fileB.data,
        origin: TestFixtures.originA,
        spaceID: Self.spaceA.id,
        mapping: mapping,
        preparedWallet: preparedA
      )
      XCTFail("Expected hash mismatch error when reusing File A prepared_wallet with File B bytes")
    } catch let error as StatementEngineError {
      switch error {
      case .parseError(let msg):
        XCTAssertTrue(msg.contains("哈希不一致"))
      default:
        XCTFail("Expected parseError for mismatched SHA-256, got \(error)")
      }
    }

    // 4. Re-inspecting File B produces File B's own prepared_wallet and builds File B's 9900-cent draft cleanly
    let inspectB = try await importStore.engine.inspectFile(filename: fileB.filename, data: fileB.data, kind: .wallet)
    let preparedB = try XCTUnwrap(inspectB.preparedWallet)
    XCTAssertEqual(preparedB.sourceFileSHA256, fileB.sha256)
    let builtB = try await importStore.engine.buildWalletDraftPlan(
      filename: fileB.filename,
      data: fileB.data,
      origin: TestFixtures.originA,
      spaceID: Self.spaceA.id,
      mapping: mapping,
      preparedWallet: preparedB
    )
    XCTAssertEqual(builtB.fileSha256, fileB.sha256)
    XCTAssertEqual(builtB.sampleRows.first?.amountCents, 9900)
    XCTAssertEqual(builtB.plan?.rowCount, 1)
  }

  // MARK: - R2 P1-1: Same-month refresh changing previewHash invalidates frozen confirm snapshot (never bypasses 409)

  func testR2_P1_1_MonthlyConfirmSnapshotRejectedWhenSameMonthRefreshChangesHash() async throws {
    let previewCall = LockedBox<Int>(0)
    let makePreview: @Sendable (String, Int64) -> MonthlyPreviewResponse = { hash, expense in
      MonthlyPreviewResponse(
        before: nil,
        after: MonthlyReportDTO(
          spaceID: "spc_household_01",
          month: "2026-12",
          baseCurrency: "CNY",
          totalNetExpenseBaseCents: expense,
          totalIncomeBaseCents: 1_000_000,
          walletCovered: true,
          pending: false,
          bankBalanced: true
        ),
        previewHash: hash,
        expenseDeltaBaseCents: nil
      )
    }

    let env = try await makeEnv { request in
      let path = request.url.path
      if path == "/api/spaces/spc_household_01/monthly/2026-12/evidence-draft" {
        return try TestFixtures.jsonResponse(MonthlyEvidenceDraftResponse(spaceID: "spc_household_01", month: "2026-12", draft: nil))
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-12/preview" {
        let idx = previewCall.withLock { n -> Int in
          n += 1
          return n
        }
        return try TestFixtures.jsonResponse(
          idx == 1 ? makePreview("hash_v1_reviewed", 120_000) : makePreview("hash_v2_refreshed", 199_900)
        )
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-12" {
        return try TestFixtures.jsonResponse(MonthlyHistoryResponse(versions: []))
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = MonthlyStore(authStore: env.auth, api: env.api, clock: env.clock.provider())
    store.selectedMonth = "2026-12"
    await store.loadCurrentMonth()
    XCTAssertEqual(store.boundPreview?.previewHash, "hash_v1_reviewed")

    // User checks review toggle & opens confirm dialog -> freezes `hash_v1_reviewed`
    store.userConfirmedReview = true
    let scope = try XCTUnwrap(env.auth.currentScope)
    let frozenSnapshot = MonthlyConfirmSnapshot(
      scope: scope,
      spaceID: Self.spaceA.id,
      month: "2026-12",
      previewHash: "hash_v1_reviewed"
    )

    // Same-month refresh arrives with a different hash (`hash_v2_refreshed`)
    let refreshed = await store.refreshPreviewWithCurrentEvidence(boundScope: scope, boundSpaceID: Self.spaceA.id)
    XCTAssertTrue(refreshed)
    XCTAssertEqual(store.boundPreview?.previewHash, "hash_v2_refreshed")
    XCTAssertFalse(store.userConfirmedReview, "Same-month refresh must clear userConfirmedReview")

    // Submitting frozen snapshot MUST be rejected (even if checkbox toggled back on) — NEVER substitutes hash_v2!
    let result1 = await store.confirmSnapshot(frozenSnapshot)
    XCTAssertNil(result1)
    store.userConfirmedReview = true
    let result2 = await store.confirmSnapshot(frozenSnapshot)
    XCTAssertNil(result2, "Frozen hash_v1 snapshot must NEVER silently submit hash_v2!")
    XCTAssertFalse(env.transport.recordedRequests.contains(where: { $0.url.path.hasSuffix("/confirm") }))
  }

  // MARK: - R2 P1-2: Missing `draft` key in MonthlyEvidenceDraftResponse fails decode and blocks save (zero POST)

  func testR2_P1_2_MissingDraftKeyFailsDecodingAndBlocksSaveWithZeroPosts() async throws {
    // 1. Direct DTO decoding: missing `draft` key MUST throw DecodingError.keyNotFound
    let missingKeyData = Data("{\"space_id\":\"spc_household_01\",\"month\":\"2026-12\"}".utf8)
    XCTAssertThrowsError(try JSONDecoder().decode(MonthlyEvidenceDraftResponse.self, from: missingKeyData)) { error in
      guard case DecodingError.keyNotFound(let key, _) = error else {
        XCTFail("Expected DecodingError.keyNotFound for missing 'draft', got \(error)")
        return
      }
      XCTAssertEqual(key.stringValue, "draft")
    }

    // 2. Direct DTO decoding: explicit `"draft": null` succeeds as `nil`
    let explicitNullData = Data("{\"space_id\":\"spc_household_01\",\"month\":\"2026-12\",\"draft\":null}".utf8)
    let decodedNull = try JSONDecoder().decode(MonthlyEvidenceDraftResponse.self, from: explicitNullData)
    XCTAssertNil(decodedNull.draft)

    // 3. Direct DTO decoding: non-null draft whose space_id/month mismatches envelope throws dataCorrupted
    let mismatchedDraftData = Data("""
    {
      "space_id": "spc_household_01",
      "month": "2026-12",
      "draft": {
        "space_id": "spc_personal_02",
        "month": "2026-12",
        "sources": [],
        "statements": [],
        "updated_by_user_id": "usr_alice",
        "created_at": "2026-12-30T00:00:00Z",
        "updated_at": "2026-12-30T00:00:00Z"
      }
    }
    """.utf8)
    XCTAssertThrowsError(try JSONDecoder().decode(MonthlyEvidenceDraftResponse.self, from: mismatchedDraftData))

    // 4. End-to-end store: GET returning 200 without `draft` key MUST enter `.failed` and block save (zero POST!)
    let env = try await makeEnv { request in
      if request.url.path == "/api/spaces/spc_household_01/monthly/2026-12/evidence-draft" && request.method == "GET" {
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/json"], body: missingKeyData)
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = MonthlyStore(authStore: env.auth, api: env.api, clock: env.clock.provider())
    store.selectedMonth = "2026-12"
    await store.loadCurrentMonth()

    XCTAssertFalse(store.evidenceDraftLoadState.isLoaded)
    XCTAssertNotNil(store.evidenceDraftLoadState.failureReason)
    XCTAssertNil(store.boundPreview)

    let scope = try XCTUnwrap(env.auth.currentScope)
    let saved = await store.saveEvidenceDraft(
      sources: [],
      statements: [],
      boundScope: scope,
      boundSpaceID: Self.spaceA.id,
      expectedMonth: "2026-12"
    )
    XCTAssertFalse(saved)
    XCTAssertFalse(
      env.transport.recordedRequests.contains(where: { $0.method == "POST" && $0.url.path.hasSuffix("/evidence-draft") }),
      "Missing `draft` key in GET response must NEVER allow saving empty draft over existing server data!"
    )
  }
}
