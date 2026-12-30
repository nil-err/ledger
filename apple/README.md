# Ledger Apple Native Client (`iOS 17+` & `macOS 14+`)

Native SwiftUI client for self-hosted `nil-err/ledger` servers (Wave 3 PR-3A + PR-3B complete personal finance loop).

## Architecture & Targets (`apple/project.yml`)

- **`Ledger` (iOS 17.0+)** — Native 4-tab HIG shell (`总览` / `待核对` + live badge / `物品` [固定资产 & 日用消耗品] / `更多` [账单导入 · 月度对账 · 报销管理 · 设置]), Space switcher, global `+` quick record with camera/photo/PDF receipt upload, document-open association (`CFBundleDocumentTypes` + `onOpenURL`), and Security Center.
- **`LedgerMac` (macOS 14.0+)** — Native 3-section `NavigationSplitView` routing all 8 sections (`总览` / `待核对` + live badge / `月度对账` / `账单导入` / `固定资产` / `日用消耗品` / `报销` / `设置`), window-level statement drag-and-drop, native `Settings` scene (`⌘,`), QuickLook receipt previews, and real-time text-focus-guarded keyboard shortcuts (`⌘N`, `⌘R`, `⌘F`, `⌘1..7`, `⌘⇧S`).
- **`LedgerCoreTests` (macOS unit-test bundle)** — Fast command-line unit tests covering `Int64` minor-unit math, Red-Team C1/C2 session/space isolation, Offline Outbox 5-state machine, 10-minute Reauth pause+replay, QuickLook temp hygiene, `.background`-only privacy mask policy, offline JavaScriptCore statement engine parsing, Review `409` conflict recovery, Fixed Assets disposal, Consumables stable `idempotency_key`, Monthly `409 monthly_preview_changed` refresh, and Reimbursements payout idempotency.

## Offline JavaScriptCore Statement Engine (`apple/Resources/StatementEngine/`)

Ledger bundles the repository's pure-JS `statements/` decryption & parsing engine into `apple/Resources/StatementEngine/statement-engine.bundle.js` and runs it completely offline inside an ephemeral Apple `JavaScriptCore` (`JSContext`) via `StatementEngineBridge`:

- **Supported Formats**: WeChat Pay `.xlsx` (including password-protected OOXML Agile encryption), Alipay `.csv` (UTF-8 / GB18030 via CoreFoundation bridge), Bank `.csv`, and single-file `.zip` archives (including ZipCrypto / AES password-protected archives).
- **Memory-Only Password Handling**: Decryption passwords exist strictly in RAM (`StatementPasswordBuffer`) and are immediately wiped upon parse completion, cancel, `.background`, privacy lock, space switch, or view dismissal — never persisted to disk, Keychain, UserDefaults, logs, or uploaded to the server.
- **Explicit Human Confirmation**: Interactive mobile/desktop sessions (`ldg_app_`) upload statement drafts (`POST /import-batches` + `PUT /original` + `POST /chunks`) and require explicit human review + confirmation before invoking `commit`. Uncommitted draft batches support `rollback`.
- **Reproducible Offline Bundle Regeneration**:

```bash
node apple/Tools/build-statement-bundle.mjs
```

This script reads `statements/` using the workspace's existing Vite toolchain, validates zero Node built-in imports and zero private strings, and regenerates `apple/Resources/StatementEngine/statement-engine.bundle.js` deterministically.

## Design & Security Invariants

1. **Single Source of Truth Design Tokens**: Consumes `../design-tokens/generated/DesignTokens.swift` and `../design-tokens/generated/Colors.xcassets` directly (Soft Charcoal dark `#14161A/#1C1F25/#242830/#20242B`, Ledger deep blue dual-track `#204D88/#74A8F0/#295E9E`, WCAG 2.2 calibrated `borderStrong` and `warningBadgeBg/Fg`).
2. **Integer Minor Units Only**: All money values use `Int64` (`*_cents`) with pure integer formatting/parsing (`MoneyFormatter`) and `.monospacedDigit()` — zero `Double`/`Float` monetary arithmetic.
3. **Layer 2 Native Auth (`ldg_app_`) & C1/C2 Isolation**: Requests freeze `(credentials, scope, spaceID)` before any `await`, verify `!Task.isCancelled && isCurrentScope && activeSpaceID == targetSpaceID` before writing UI state, pass frozen `sentCredentials` to `handlePassiveSessionInvalidation` on `401`, and never treat `403 reauth_required` or `409` conflicts as session invalidation. All feature stores & open modal sheets tear down synchronously on logout, space switch, or privacy lock.
4. **Offline Outbox (`Application Support`, never `Caches`)**: Partitioned by `(originHash, userId)`, never counted in official Overview totals until confirmed, preserved across passive 401 (100% invisible to other accounts on the same device), hard-confirmed on active logout (keep vs destroy), and stops at `.unknownAfter7d` past the 7-day server idempotency TTL without rotating `idempotency_key`.
5. **Public Placeholder Bundle ID & Parameterized Release**: Public builds use `org.example.ledger` via `Config/Base.xcconfig` with `CODE_SIGNING_ALLOWED=NO`, zero App Groups, and zero Share Extensions. `LedgerMac` disables App Sandbox (`ENABLE_APP_SANDBOX=NO`), keeps Hardened Runtime (`ENABLE_HARDENED_RUNTIME=YES`), and integrates Sparkle 2 (`2.11.1`, pinned in `Package.resolved`) with a "检查更新…" menu item that only activates when valid HTTPS `SUFeedURL` and 32-byte Base64 `SUPublicEDKey` are injected at build time. Private Developer ID notarization, Sparkle EdDSA feed generation, and iOS TestFlight uploads are driven externally via `apple/release.sh` or untracked `Config/LocalSigning.xcconfig` (see `Config/LocalSigning.xcconfig.example`).

## Unsigned Local Verification (macOS with Xcode + XcodeGen)

```bash
cd apple
xcodegen generate
xcodebuild -project Ledger.xcodeproj -scheme LedgerMac -destination 'platform=macOS' CODE_SIGNING_ALLOWED=NO build
xcodebuild -project Ledger.xcodeproj -scheme Ledger -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
xcodebuild -project Ledger.xcodeproj -scheme Ledger -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build
xcodebuild -project Ledger.xcodeproj -scheme LedgerCoreTests -destination 'platform=macOS' CODE_SIGNING_ALLOWED=NO test
```
