# Ledger Apple Native Client (`iOS 17+` & `macOS 14+`)

Native SwiftUI client for self-hosted `nil-err/ledger` servers (Wave 3 PR-3A core vertical slice).

## Architecture & Targets (`apple/project.yml`)

- **`Ledger` (iOS 17.0+)** — Native 4-tab HIG shell (`总览` / `待核对` + live badge / `物品` / `更多`), Space switcher, global `+` quick record with camera/photo/PDF receipt upload, and Security Center.
- **`LedgerMac` (macOS 14.0+)** — Native 3-section `NavigationSplitView`, window toolbar, native `Settings` scene (`⌘,`), drag-and-drop receipt attachments, and focus-safe keyboard shortcuts (`⌘N`, `⌘R`, `⌘F`, `⌘1..6`, `⌘⇧S`).
- **`LedgerCoreTests` (macOS unit-test bundle)** — Fast command-line unit tests covering `Int64` minor-unit math, Red-Team C1 5-scenario session/cache isolation, Offline Outbox 5-state machine, 10-minute Reauth pause+replay, QuickLook temp hygiene, and `.background`-only privacy mask policy.

## Design & Security Invariants

1. **Single Source of Truth Design Tokens**: Consumes `../design-tokens/generated/DesignTokens.swift` and `../design-tokens/generated/Colors.xcassets` directly (Soft Charcoal dark `#14161A/#1C1F25/#242830/#20242B`, Ledger deep blue dual-track `#204D88/#74A8F0/#295E9E`, WCAG 2.2 calibrated `borderStrong` and `warningBadgeBg/Fg`).
2. **Integer Minor Units Only**: All money values use `Int64` (`*_cents`) with pure integer formatting/parsing (`MoneyFormatter`) and `.monospacedDigit()` — zero `Double`/`Float` monetary arithmetic.
3. **Layer 2 Native Auth (`ldg_app_`) & C1 Generation Isolation**: Requests capture `(origin, userID, sessionGen)`, send `Authorization: Bearer ldg_app_...` only (never Cookies or CSRF), and reject origin mismatches. `401 totp_required`/`totp_invalid` stay on login; `403 reauth_required` pauses for 10m password reauth and replays once; stale-generation 401s or late responses are discarded.
4. **Offline Outbox (`Application Support`, never `Caches`)**: Partitioned by `(originHash, userId)`, never counted in official Overview totals until confirmed, preserved across passive 401 (100% invisible to other accounts on the same device), hard-confirmed on active logout (keep vs destroy), and stops at `.unknownAfter7d` past the 7-day server idempotency TTL without rotating `idempotency_key`.
5. **Public Placeholder Bundle ID**: Public builds use `org.example.ledger` with `CODE_SIGNING_ALLOWED=NO`, zero App Groups, and zero Share Extensions. Private signing overrides live outside the repository (see `Config/LocalSigning.xcconfig.example`).

## Unsigned Local Verification (macOS with Xcode + XcodeGen)

```bash
cd apple
xcodegen generate
xcodebuild -project Ledger.xcodeproj -scheme LedgerMac -destination 'platform=macOS' CODE_SIGNING_ALLOWED=NO build
xcodebuild -project Ledger.xcodeproj -scheme Ledger -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
xcodebuild -project Ledger.xcodeproj -scheme LedgerCoreTests -destination 'platform=macOS' CODE_SIGNING_ALLOWED=NO test
```
