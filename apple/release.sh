#!/usr/bin/env bash
# Parameterized Apple release script for Ledger:
#   - macOS: Developer ID Application + Hardened Runtime + Apple Notarization + Sparkle 2 EdDSA feed
#   - iOS:   Manual App Store Distribution archive/export + TestFlight upload via altool
#
# Security guarantees:
#   - Zero hardcoded secrets, keys, private domains, Team IDs, or profile UUIDs.
#   - Rejects placeholder bundle identifiers (example/invalid) and non-HTTPS/placeholder feed URLs.
#   - Never prints ASC API key/issuer values or private key paths; never enables shell tracing.
#   - Only writes final public feed artifacts into FEED_OUTPUT_DIR (all scratch stays in mktemp).
set -euo pipefail
umask 077

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

APPLE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

CHANNEL=""
VERSION=""
BUILD_NUMBER=""
RELEASE_NOTES=""
FEED_OUT_DIR="${FEED_OUTPUT_DIR:-}"
SIGN_UPDATE_CMD="${SIGN_UPDATE_CMD:-${SPARKLE_SIGN_WRAPPER:-}}"
BUNDLE_ID="${PRODUCT_BUNDLE_IDENTIFIER:-${BUNDLE_ID:-}}"
RELEASE_BASE_URL="${RELEASE_BASE_URL:-}"
SPARKLE_ACCOUNT="${SPARKLE_ACCOUNT:-ledger}"
TESTFLIGHT_URL="${TESTFLIGHT_URL:-itms-beta://}"
DRY_RUN=0

WORK_DIR=""
GENERATED_XCODEPROJ=0
HAD_IOS_PLIST=0
HAD_MAC_PLIST=0
HAD_MAC_ENTITLEMENTS=0

usage() {
  cat <<'EOF'
Usage:
  apple/release.sh \
    --channel macos-notarize|ios-testflight|both \
    --version <X.Y.Z> \
    --build-number <positive-integer> \
    [--notes <release-notes>] \
    [--feed-out-dir <dir>] \
    [--sign-update <cmd>] \
    [--bundle-id <reverse-dns-id>] \
    [--release-base-url <https-url>] \
    [--sparkle-account <account>] \
    [--testflight-url <url>] \
    [--dry-run | --print-plan]

Required environment variables (or CLI equivalents):
  Common:
    APPLE_TEAM_ID              10-character Apple Developer Team ID
    PRODUCT_BUNDLE_IDENTIFIER  Release bundle ID (or BUNDLE_ID / --bundle-id; rejects example/invalid)
    FEED_OUTPUT_DIR            Output directory for public feed files (or --feed-out-dir)
    ASC_API_KEY_ID             App Store Connect API Key ID
    ASC_API_ISSUER_ID          App Store Connect API Issuer ID
    ASC_API_KEY_PATH           Optional path to AuthKey_<ID>.p8 (default ~/.appstoreconnect/private_keys/AuthKey_<ID>.p8)

  macOS channel (macos-notarize / both):
    MACOS_DEVELOPER_ID_SHA1    40-char SHA-1 of Developer ID Application certificate
    RELEASE_BASE_URL           Clean HTTPS base URL for Sparkle feed & ZIP downloads (or --release-base-url)
    SPARKLE_PUBLIC_ED_KEY      32-byte Base64 Sparkle 2 Ed25519 public key
    SIGN_UPDATE_CMD            Sparkle sign_update executable or wrapper (or SPARKLE_SIGN_WRAPPER / --sign-update)
    SPARKLE_ACCOUNT            Optional Sparkle Keychain account name (default: ledger)

  iOS channel (ios-testflight / both):
    IOS_DISTRIBUTION_SHA1      40-char SHA-1 of Apple Distribution certificate
    IOS_MAIN_PROFILE_UUID      UUID of installed App Store provisioning profile (zero App Groups)
EOF
}

die() {
  printf '[ERROR] %s\n' "$*" >&2
  exit 1
}

info() {
  printf '[INFO]  %s\n' "$*"
}

cleanup() {
  local rc=$?
  if [[ -n "$WORK_DIR" && -d "$WORK_DIR" ]]; then
    rm -rf "$WORK_DIR" || true
  fi
  if [[ "$GENERATED_XCODEPROJ" -eq 1 ]]; then
    rm -rf "$APPLE_DIR/Ledger.xcodeproj" || true
    if [[ "$HAD_IOS_PLIST" -eq 0 ]]; then
      rm -f "$APPLE_DIR/Sources/iOS/Info.plist" || true
    fi
    if [[ "$HAD_MAC_PLIST" -eq 0 ]]; then
      rm -f "$APPLE_DIR/Sources/macOS/Info.plist" || true
    fi
    if [[ "$HAD_MAC_ENTITLEMENTS" -eq 0 ]]; then
      rm -f "$APPLE_DIR/Sources/macOS/LedgerMac.entitlements" || true
    fi
  fi
  exit "$rc"
}
trap cleanup EXIT INT TERM

# ----------------------------
# 1. Argument parsing
# ----------------------------
while [[ $# -gt 0 ]]; do
  case "$1" in
    --channel)
      [[ $# -ge 2 ]] || die "--channel requires a value"
      CHANNEL="$2"; shift 2 ;;
    --version)
      [[ $# -ge 2 ]] || die "--version requires a value"
      VERSION="$2"; shift 2 ;;
    --build-number)
      [[ $# -ge 2 ]] || die "--build-number requires a value"
      BUILD_NUMBER="$2"; shift 2 ;;
    --notes)
      [[ $# -ge 2 ]] || die "--notes requires a value"
      RELEASE_NOTES="$2"; shift 2 ;;
    --feed-out-dir)
      [[ $# -ge 2 ]] || die "--feed-out-dir requires a path"
      FEED_OUT_DIR="$2"; shift 2 ;;
    --sign-update)
      [[ $# -ge 2 ]] || die "--sign-update requires a path"
      SIGN_UPDATE_CMD="$2"; shift 2 ;;
    --bundle-id)
      [[ $# -ge 2 ]] || die "--bundle-id requires a value"
      BUNDLE_ID="$2"; shift 2 ;;
    --release-base-url)
      [[ $# -ge 2 ]] || die "--release-base-url requires a value"
      RELEASE_BASE_URL="$2"; shift 2 ;;
    --sparkle-account)
      [[ $# -ge 2 ]] || die "--sparkle-account requires a value"
      SPARKLE_ACCOUNT="$2"; shift 2 ;;
    --testflight-url)
      [[ $# -ge 2 ]] || die "--testflight-url requires a value"
      TESTFLIGHT_URL="$2"; shift 2 ;;
    --dry-run|--print-plan)
      DRY_RUN=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      die "Unknown argument: $1" ;;
  esac
done

case "$CHANNEL" in
  macos-notarize|ios-testflight|both) ;;
  *) die "--channel must be macos-notarize|ios-testflight|both (got: '${CHANNEL}')" ;;
esac

[[ "$VERSION" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || \
  die "--version must be X.Y.Z without leading zeros (got: '${VERSION}')"

[[ "$BUILD_NUMBER" =~ ^[1-9][0-9]*$ ]] || \
  die "--build-number must be a positive integer (got: '${BUILD_NUMBER}')"

if [[ -z "$RELEASE_NOTES" ]]; then
  RELEASE_NOTES="Ledger v${VERSION} (build ${BUILD_NUMBER})"
fi

if [[ -z "$SIGN_UPDATE_CMD" ]]; then
  SIGN_UPDATE_CMD="${SPARKLE_DIR:-${HOME}/.local/opt/sparkle}/bin/sign_update"
fi

# ----------------------------
# 2. Input validation (anti-placeholder & contract gates)
# ----------------------------
APPLE_TEAM_ID="${APPLE_TEAM_ID:-}"
[[ "$APPLE_TEAM_ID" =~ ^[A-Z0-9]{10}$ ]] || \
  die "APPLE_TEAM_ID must be a 10-character uppercase alphanumeric Team ID"

validate_bundle_id() {
  local bid="$1"
  [[ -n "$bid" ]] || die "PRODUCT_BUNDLE_IDENTIFIER (or --bundle-id) is required"
  local lower
  lower="$(printf '%s' "$bid" | tr 'A-Z' 'a-z')"
  if [[ "$lower" == org.example.* || "$lower" == com.example.* || "$lower" == *.example || "$lower" == *.example.* || "$lower" == *invalid* ]]; then
    die "Refusing placeholder bundle identifier '${bid}' for signed release"
  fi
  if [[ ! "$bid" =~ ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ ]]; then
    die "Invalid reverse-DNS bundle identifier: '${bid}'"
  fi
}

validate_release_url() {
  local url="$1"
  [[ -n "$url" ]] || die "RELEASE_BASE_URL (or --release-base-url) is required for macOS Sparkle releases"
  python3 - "$url" <<'PY'
import re, sys
from urllib.parse import urlsplit

val = sys.argv[1]
if not val.startswith("https://") or re.search(r"[\s\\?#\x00-\x1f\x7f]", val):
    sys.exit("RELEASE_BASE_URL must be a clean HTTPS URL")
u = urlsplit(val)
host = (u.hostname or "").rstrip(".").lower()
if (
    u.username is not None
    or u.port == 0
    or not host
    or not re.fullmatch(r"[a-z0-9.-]+", host)
    or re.search(r"(^|\.)(example\.(com|org|net)|example|invalid|localhost)$", host)
):
    sys.exit(f"RELEASE_BASE_URL host '{host}' is not allowed for production Sparkle feeds")
PY
}

validate_ed25519_pubkey() {
  local key="$1"
  [[ -n "$key" ]] || die "SPARKLE_PUBLIC_ED_KEY is required for macOS Sparkle releases"
  python3 - "$key" <<'PY'
import base64, sys
try:
    raw = base64.b64decode(sys.argv[1], validate=True)
except Exception:
    sys.exit("SPARKLE_PUBLIC_ED_KEY is not valid Base64")
if len(raw) != 32:
    sys.exit(f"SPARKLE_PUBLIC_ED_KEY must decode to 32 bytes (got {len(raw)})")
PY
}

validate_testflight_url() {
  local url="$1"
  python3 - "$url" <<'PY'
import sys
from urllib.parse import urlsplit

u = urlsplit(sys.argv[1])
if not (u.scheme == "itms-beta" or (u.scheme == "https" and (u.hostname or "").lower() == "testflight.apple.com")):
    sys.exit("TESTFLIGHT_URL must use itms-beta:// or https://testflight.apple.com")
PY
}

validate_bundle_id "$BUNDLE_ID"
[[ -n "$FEED_OUT_DIR" ]] || die "FEED_OUTPUT_DIR (or --feed-out-dir) is required"

APPCAST_URL=""
MACOS_DEVELOPER_ID_SHA1_NORM=""
IOS_DISTRIBUTION_SHA1_NORM=""
IOS_MAIN_PROFILE_UUID_NORM=""

if [[ "$CHANNEL" == "macos-notarize" || "$CHANNEL" == "both" ]]; then
  validate_release_url "$RELEASE_BASE_URL"
  RELEASE_BASE_URL="${RELEASE_BASE_URL%/}"
  APPCAST_URL="${RELEASE_BASE_URL}/appcast.xml"
  validate_ed25519_pubkey "${SPARKLE_PUBLIC_ED_KEY:-}"
  MACOS_DEVELOPER_ID_SHA1_NORM="$(printf '%s' "${MACOS_DEVELOPER_ID_SHA1:-}" | tr 'a-f' 'A-F')"
  [[ "$MACOS_DEVELOPER_ID_SHA1_NORM" =~ ^[0-9A-F]{40}$ ]] || \
    die "MACOS_DEVELOPER_ID_SHA1 must be a 40-character hex SHA-1"
fi

if [[ "$CHANNEL" == "ios-testflight" || "$CHANNEL" == "both" ]]; then
  validate_testflight_url "$TESTFLIGHT_URL"
  IOS_DISTRIBUTION_SHA1_NORM="$(printf '%s' "${IOS_DISTRIBUTION_SHA1:-}" | tr 'a-f' 'A-F')"
  [[ "$IOS_DISTRIBUTION_SHA1_NORM" =~ ^[0-9A-F]{40}$ ]] || \
    die "IOS_DISTRIBUTION_SHA1 must be a 40-character hex SHA-1"
  IOS_MAIN_PROFILE_UUID_NORM="$(printf '%s' "${IOS_MAIN_PROFILE_UUID:-}" | tr 'a-f' 'A-F')"
  [[ "$IOS_MAIN_PROFILE_UUID_NORM" =~ ^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$ ]] || \
    die "IOS_MAIN_PROFILE_UUID must be a valid UUID"
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  cat <<EOF
================================================================================
LEDGER APPLE RELEASE DRY-RUN PLAN
================================================================================
Apple Dir        : ${APPLE_DIR}
Channel          : ${CHANNEL}
Version / Build  : ${VERSION} (${BUILD_NUMBER})
Bundle ID        : ${BUNDLE_ID}
Apple Team ID    : ${APPLE_TEAM_ID}
Feed Output Dir  : ${FEED_OUT_DIR}
Release Base URL : ${RELEASE_BASE_URL:-<unused-for-ios-only>}
Sparkle Feed URL : ${APPCAST_URL:-<unused-for-ios-only>}
Sparkle Signer   : ${SIGN_UPDATE_CMD} (account=${SPARKLE_ACCOUNT})
macOS DevID SHA1 : ${MACOS_DEVELOPER_ID_SHA1_NORM:-<unused>}
iOS Dist SHA1    : ${IOS_DISTRIBUTION_SHA1_NORM:-<unused>}
iOS Profile UUID : ${IOS_MAIN_PROFILE_UUID_NORM:-<unused>}
================================================================================
DRY-RUN PASSED: parameters and contracts validated; no build or signing executed.
EOF
  exit 0
fi

# ----------------------------
# 3. macOS host & toolchain setup
# ----------------------------
[[ "$(uname -s)" == "Darwin" ]] || die "Signed Apple releases must run on macOS (current OS: $(uname -s))"

export SDKROOT="$(xcrun --show-sdk-path)"
[[ -n "$SDKROOT" && -d "$SDKROOT" ]] || die "Unable to resolve valid SDKROOT via xcrun --show-sdk-path"

command -v xcodegen >/dev/null 2>&1 || die "xcodegen not found in PATH"
command -v xcodebuild >/dev/null 2>&1 || die "xcodebuild not found in PATH"
command -v codesign >/dev/null 2>&1 || die "codesign not found in PATH"
command -v ditto >/dev/null 2>&1 || die "ditto not found in PATH"
command -v security >/dev/null 2>&1 || die "security not found in PATH"
command -v python3 >/dev/null 2>&1 || die "python3 not found in PATH"

ASC_API_KEY_ID_VAL="${ASC_API_KEY_ID:-}"
ASC_API_ISSUER_ID_VAL="${ASC_API_ISSUER_ID:-}"
[[ "$ASC_API_KEY_ID_VAL" =~ ^[A-Za-z0-9]+$ && -n "$ASC_API_ISSUER_ID_VAL" ]] || \
  die "ASC_API_KEY_ID and ASC_API_ISSUER_ID are required"

ASC_KEY_PATH="${ASC_API_KEY_PATH:-${HOME}/.appstoreconnect/private_keys/AuthKey_${ASC_API_KEY_ID_VAL}.p8}"
[[ -f "$ASC_KEY_PATH" && -r "$ASC_KEY_PATH" ]] || \
  die "Readable App Store Connect .p8 private key is missing"

mkdir -p "$FEED_OUT_DIR"
FEED_OUT_DIR="$(cd "$FEED_OUT_DIR" && pwd -P)"

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ledger-apple-release.XXXXXX")"
chmod 700 "$WORK_DIR"
SOURCE_PACKAGES_DIR="$WORK_DIR/SourcePackages"
mkdir -p "$SOURCE_PACKAGES_DIR"

# Run xcodebuild/xcodegen/codesign without exposing ASC credentials in environment.
run_clean_env() {
  env -u ASC_API_KEY_ID -u ASC_API_ISSUER_ID -u ASC_API_KEY_PATH "$@"
}

ensure_xcodeproj() {
  if [[ "$GENERATED_XCODEPROJ" -eq 1 ]]; then
    return 0
  fi
  if [[ -e "$APPLE_DIR/Ledger.xcodeproj" || -L "$APPLE_DIR/Ledger.xcodeproj" ]]; then
    die "Existing $APPLE_DIR/Ledger.xcodeproj found; remove or move it before running release.sh"
  fi
  [[ -e "$APPLE_DIR/Sources/iOS/Info.plist" ]] && HAD_IOS_PLIST=1
  [[ -e "$APPLE_DIR/Sources/macOS/Info.plist" ]] && HAD_MAC_PLIST=1
  [[ -e "$APPLE_DIR/Sources/macOS/LedgerMac.entitlements" ]] && HAD_MAC_ENTITLEMENTS=1

  GENERATED_XCODEPROJ=1
  info "Generating Ledger.xcodeproj via xcodegen"
  (cd "$APPLE_DIR" && run_clean_env xcodegen generate)
  [[ -f "$APPLE_DIR/Ledger.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved" ]] || \
    die "Package.resolved was not copied into generated Ledger.xcodeproj"
}

# ----------------------------
# 4. macOS Developer ID + Notarization + Sparkle 2 channel
# ----------------------------
run_macos_channel() {
  info "=== macOS Developer ID + Notarization + Sparkle 2 ==="

  [[ -x "$SIGN_UPDATE_CMD" ]] || die "Sparkle sign_update command is missing or not executable: $SIGN_UPDATE_CMD"

  # Preflight Developer ID identity
  local identities
  identities="$(run_clean_env security find-identity -v -p codesigning)"
  python3 - "$identities" "$MACOS_DEVELOPER_ID_SHA1_NORM" "$APPLE_TEAM_ID" <<'PY'
import re, sys
identities, sha, team = sys.argv[1], sys.argv[2], sys.argv[3]
pattern = rf'^\s*\d+\)\s+{re.escape(sha)}\s+"Developer ID Application:\s+[^\n]+\({re.escape(team)}\)"'
if not re.search(pattern, identities, re.MULTILINE):
    sys.exit("Matching Developer ID Application identity not found in keychain for team")
PY

  ensure_xcodeproj

  local mac_entitlements="$APPLE_DIR/Sources/macOS/LedgerMac.entitlements"
  [[ -f "$mac_entitlements" ]] || die "Missing generated macOS entitlements at $mac_entitlements"

  local mac_archive="$WORK_DIR/LedgerMac.xcarchive"
  local mac_derived="$WORK_DIR/DerivedData-macOS"
  local mac_build_args=(
    -project "$APPLE_DIR/Ledger.xcodeproj"
    -scheme LedgerMac
    -configuration Release
    -destination "platform=macOS,arch=arm64"
    -derivedDataPath "$mac_derived"
    -clonedSourcePackagesDirPath "$SOURCE_PACKAGES_DIR"
    "PRODUCT_BUNDLE_IDENTIFIER=${BUNDLE_ID}"
    "MARKETING_VERSION=${VERSION}"
    "CURRENT_PROJECT_VERSION=${BUILD_NUMBER}"
    "DEVELOPMENT_TEAM=${APPLE_TEAM_ID}"
    "CODE_SIGNING_ALLOWED=NO"
    "CODE_SIGNING_REQUIRED=NO"
    "CODE_SIGN_IDENTITY="
    "ENABLE_APP_SANDBOX=NO"
    "ENABLE_HARDENED_RUNTIME=YES"
    "ARCHS=arm64"
    "ONLY_ACTIVE_ARCH=NO"
    "LEDGER_SU_FEED_URL=${APPCAST_URL}"
    "LEDGER_SU_PUBLIC_ED_KEY=${SPARKLE_PUBLIC_ED_KEY}"
  )

  info "Validating resolved LedgerMac Release build settings"
  run_clean_env xcodebuild -showBuildSettings -json "${mac_build_args[@]}" > "$WORK_DIR/mac-settings.json"
  python3 - "$WORK_DIR/mac-settings.json" "$BUNDLE_ID" "$VERSION" "$BUILD_NUMBER" "$APPCAST_URL" "$SPARKLE_PUBLIC_ED_KEY" <<'PY'
import json, sys
path, bid, ver, build, feed_url, pub_key = sys.argv[1:7]
entries = [e["buildSettings"] for e in json.loads(open(path, encoding="utf-8").read()) if e.get("target") == "LedgerMac"]
if len(entries) != 1:
    sys.exit("LedgerMac target build settings not found")
s = entries[0]
expected = {
    "PRODUCT_BUNDLE_IDENTIFIER": bid,
    "MARKETING_VERSION": ver,
    "CURRENT_PROJECT_VERSION": build,
    "ENABLE_HARDENED_RUNTIME": "YES",
    "ENABLE_APP_SANDBOX": "NO",
    "CODE_SIGNING_ALLOWED": "NO",
    "LEDGER_SU_FEED_URL": feed_url,
    "LEDGER_SU_PUBLIC_ED_KEY": pub_key,
}
for k, v in expected.items():
    if s.get(k) != v:
        sys.exit(f"LedgerMac build setting mismatch for {k}: expected '{v}', got '{s.get(k)}'")
PY

  info "Archiving LedgerMac (arm64 Release)"
  run_clean_env xcodebuild archive -jobs 2 -archivePath "$mac_archive" "${mac_build_args[@]}"

  local archived_app="$mac_archive/Products/Applications/Ledger.app"
  [[ -d "$archived_app" ]] || die "Expected archived app missing: $archived_app"

  local staged_dir="$WORK_DIR/macos-stage"
  mkdir -p "$staged_dir"
  local app_path="$staged_dir/Ledger.app"
  run_clean_env ditto "$archived_app" "$app_path"

  # Verify Info.plist & arm64 architecture
  python3 - "$app_path/Contents/Info.plist" "$BUNDLE_ID" "$VERSION" "$BUILD_NUMBER" "$APPCAST_URL" "$SPARKLE_PUBLIC_ED_KEY" <<'PY'
import plistlib, sys
plist_path, bid, ver, build, feed_url, pub_key = sys.argv[1:7]
info = plistlib.loads(open(plist_path, "rb").read())
expected = {
    "CFBundleIdentifier": bid,
    "CFBundleExecutable": "Ledger",
    "CFBundleShortVersionString": ver,
    "CFBundleVersion": build,
    "SUFeedURL": feed_url,
    "SUPublicEDKey": pub_key,
}
for k, v in expected.items():
    if str(info.get(k, "")) != v:
        sys.exit(f"Ledger.app Info.plist mismatch for {k}: expected '{v}', got '{info.get(k)}'")
PY

  local archs
  archs="$(run_clean_env lipo -archs "$app_path/Contents/MacOS/Ledger" | tr -d '[:space:]')"
  [[ "$archs" == "arm64" ]] || die "Expected arm64 Ledger binary, got '${archs}'"

  # Inside-out Developer ID signing: Sparkle nested components -> Sparkle.framework -> Ledger.app
  local sparkle_fw="$app_path/Contents/Frameworks/Sparkle.framework"
  local sparkle_cur="$sparkle_fw/Versions/Current"
  [[ -d "$sparkle_cur" ]] || die "Embedded Sparkle.framework missing at $sparkle_fw"

  local sparkle_components=(
    "$sparkle_cur/Autoupdate"
    "$sparkle_cur/Updater.app"
    "$sparkle_cur/XPCServices/Downloader.xpc"
    "$sparkle_cur/XPCServices/Installer.xpc"
  )
  for comp in "${sparkle_components[@]}"; do
    [[ -e "$comp" ]] || die "Expected Sparkle nested component missing: $comp"
    info "Signing nested Sparkle component: $(basename "$comp")"
    run_clean_env codesign --force --sign "$MACOS_DEVELOPER_ID_SHA1_NORM" --options runtime --timestamp "$comp"
  done

  info "Signing Sparkle.framework"
  run_clean_env codesign --force --sign "$MACOS_DEVELOPER_ID_SHA1_NORM" --options runtime --timestamp "$sparkle_fw"

  info "Signing Ledger.app with Developer ID Application + Hardened Runtime"
  run_clean_env codesign --force --sign "$MACOS_DEVELOPER_ID_SHA1_NORM" --options runtime --timestamp \
    --entitlements "$mac_entitlements" "$app_path"

  verify_signed_macos_app() {
    local target_app="$1"
    run_clean_env codesign --verify --deep --strict -R='anchor apple generic' "$target_app"
    local sig_info ent_xml cert_dir
    sig_info="$(run_clean_env codesign --display --verbose=4 "$target_app" 2>&1)"
    ent_xml="$(run_clean_env codesign --display --entitlements - --xml "$target_app")"
    cert_dir="$(mktemp -d "$WORK_DIR/cert-check.XXXXXX")"
    run_clean_env codesign --display "--extract-certificates=${cert_dir}/cert-" "$target_app" 2>/dev/null

    python3 - "$sig_info" "$ent_xml" "$cert_dir/cert-0" "$BUNDLE_ID" "$APPLE_TEAM_ID" "$MACOS_DEVELOPER_ID_SHA1_NORM" <<'PY'
import hashlib, plistlib, sys
sig_info, ent_xml, cert_path, bid, team, expected_sha = sys.argv[1:7]
lines = sig_info.splitlines()
if f"Identifier={bid}" not in lines:
    sys.exit("Signed macOS app Identifier mismatch")
if f"TeamIdentifier={team}" not in lines:
    sys.exit("Signed macOS app TeamIdentifier mismatch")
if not any("flags=" in line and "runtime" in line for line in lines):
    sys.exit("Signed macOS app missing Hardened Runtime flag")
if not any(line.startswith("Authority=Developer ID Application: ") for line in lines):
    sys.exit("Signed macOS app not signed with Developer ID Application")
if not any(line.startswith("Timestamp=") for line in lines):
    sys.exit("Signed macOS app missing secure timestamp")

leaf_sha = hashlib.sha1(open(cert_path, "rb").read()).hexdigest().upper()
if leaf_sha != expected_sha:
    sys.exit(f"Signed macOS app leaf cert SHA-1 mismatch: got {leaf_sha}")

ent = plistlib.loads(ent_xml.encode("utf-8")) if ent_xml.strip() else {}
if not isinstance(ent, dict):
    sys.exit("Invalid macOS entitlements plist")
if "com.apple.security.app-sandbox" in ent:
    sys.exit("Out-of-App-Store macOS build must not carry com.apple.security.app-sandbox")
if "com.apple.security.application-groups" in ent:
    sys.exit("Ledger macOS build must not carry com.apple.security.application-groups")
allowed = {
    "com.apple.security.network.client",
    "com.apple.security.files.user-selected.read-write",
}
unexpected = set(ent.keys()) - allowed
if unexpected:
    sys.exit(f"Unexpected macOS entitlements present: {sorted(unexpected)}")
PY
    rm -rf "$cert_dir"
  }

  verify_signed_macos_app "$app_path"

  # Submit to Apple Notary Service
  local submission_zip="$WORK_DIR/submission.zip"
  info "Packing notarization submission archive"
  run_clean_env ditto -c -k --sequesterRsrc --keepParent "$app_path" "$submission_zip"

  info "Submitting to Apple notarytool (--wait)"
  local notary_json="$WORK_DIR/notary-result.json"
  xcrun notarytool submit "$submission_zip" \
    --key "$ASC_KEY_PATH" \
    --key-id "$ASC_API_KEY_ID_VAL" \
    --issuer "$ASC_API_ISSUER_ID_VAL" \
    --wait --output-format json > "$notary_json"

  python3 - "$notary_json" <<'PY'
import json, sys
data = json.loads(open(sys.argv[1], encoding="utf-8").read())
status = data.get("status")
sub_id = data.get("id", "unknown")
print(f"[INFO]  notarytool id={sub_id} status={status}")
if status != "Accepted":
    sys.exit(f"Apple notarization failed with status={status} (id={sub_id})")
PY

  info "Stapling and assessing notarized Ledger.app"
  run_clean_env xcrun stapler staple "$app_path"
  run_clean_env xcrun stapler validate "$app_path"
  run_clean_env spctl --assess --type execute "$app_path"

  # Repack notarized + stapled app into final Sparkle archive
  local feed_stage="$WORK_DIR/feed-stage-macos"
  mkdir -p "$feed_stage"
  local zip_name="Ledger-${VERSION}-${BUILD_NUMBER}-arm64.zip"
  local final_zip="$feed_stage/$zip_name"
  run_clean_env ditto -c -k --sequesterRsrc --keepParent "$app_path" "$final_zip"

  # Round-trip unpack verification
  local unpack_dir="$WORK_DIR/macos-unpacked"
  mkdir -p "$unpack_dir"
  run_clean_env ditto -x -k "$final_zip" "$unpack_dir"
  verify_signed_macos_app "$unpack_dir/Ledger.app"
  run_clean_env xcrun stapler validate "$unpack_dir/Ledger.app"
  run_clean_env spctl --assess --type execute "$unpack_dir/Ledger.app"

  # Sign Sparkle EdDSA & generate appcast.xml + merged latest.json
  info "Generating Sparkle 2 EdDSA signature, appcast.xml, and latest.json"
  local sign_out
  sign_out="$(run_clean_env "$SIGN_UPDATE_CMD" --account "$SPARKLE_ACCOUNT" "$final_zip")"

  python3 - "$final_zip" "$sign_out" "$VERSION" "$BUILD_NUMBER" "$RELEASE_NOTES" "$RELEASE_BASE_URL" "$FEED_OUT_DIR/latest.json" "$feed_stage" <<'PY'
import base64
from datetime import datetime, timezone
from email.utils import format_datetime
import hashlib
import json
from pathlib import Path
import sys
import xml.etree.ElementTree as ET

SPARKLE = "http://www.andymatuschak.org/xml-namespaces/sparkle"
ET.register_namespace("sparkle", SPARKLE)

archive = Path(sys.argv[1])
sign_out = sys.argv[2].strip()
version = sys.argv[3]
build = sys.argv[4]
notes = sys.argv[5]
base_url = sys.argv[6].rstrip("/")
existing_latest = Path(sys.argv[7])
stage = Path(sys.argv[8])

attrs = ET.fromstring(f'<enclosure xmlns:sparkle="{SPARKLE}" {sign_out}/>').attrib
signature = attrs.get(f"{{{SPARKLE}}}edSignature", "")
if len(base64.b64decode(signature, validate=True)) != 64:
    sys.exit("Invalid Sparkle EdDSA signature length (expected 64 bytes)")
actual_size = archive.stat().st_size
if int(attrs.get("length", "-1")) != actual_size:
    sys.exit(f"Sparkle sign_update length mismatch: got {attrs.get('length')}, actual {actual_size}")

manifest = {"schema_version": 1}
if existing_latest.exists():
    raw = existing_latest.read_bytes()
    if not raw.strip():
        sys.exit("Existing latest.json is empty")
    manifest = json.loads(raw)
    if not isinstance(manifest, dict) or manifest.get("schema_version") != 1:
        sys.exit("Existing latest.json has invalid schema_version")
    prev_mac = manifest.get("macos")
    if isinstance(prev_mac, dict) and prev_mac.get("build") is not None:
        if int(build) <= int(prev_mac["build"]):
            sys.exit(f"macOS build number must strictly increase (previous={prev_mac['build']}, current={build})")

now = datetime.now(timezone.utc).replace(microsecond=0)
timestamp = now.isoformat().replace("+00:00", "Z")
digest = hashlib.sha256(archive.read_bytes()).hexdigest()
download_url = f"{base_url}/{archive.name}"

entry = {
    "version": version,
    "build": build,
    "notes": notes,
    "published_at": timestamp,
    "min_os": "14.0",
    "download_url": download_url,
    "sha256": digest,
}

rss = ET.Element("rss", version="2.0")
channel = ET.SubElement(rss, "channel")
ET.SubElement(channel, "title").text = "Ledger"
item = ET.SubElement(channel, "item")
ET.SubElement(item, "title").text = version
ET.SubElement(item, "pubDate").text = format_datetime(now, usegmt=True)
ET.SubElement(item, "description", {f"{{{SPARKLE}}}format": "plain-text"}).text = notes
ET.SubElement(item, f"{{{SPARKLE}}}version").text = build
ET.SubElement(item, f"{{{SPARKLE}}}shortVersionString").text = version
ET.SubElement(item, f"{{{SPARKLE}}}minimumSystemVersion").text = "14.0"
ET.SubElement(item, "enclosure", {
    "url": download_url,
    "length": str(actual_size),
    "type": "application/octet-stream",
    f"{{{SPARKLE}}}edSignature": signature,
})
xml_bytes = ET.tostring(rss, encoding="utf-8", xml_declaration=True)
ET.fromstring(xml_bytes)
(stage / "appcast.xml").write_bytes(xml_bytes)

manifest["macos"] = entry
manifest["updated_at"] = timestamp
(stage / "latest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(f"[INFO]  macOS archive={archive.name} size={actual_size} sha256={digest}")
PY

  for f in "$final_zip" "$feed_stage/appcast.xml" "$feed_stage/latest.json"; do
    chmod 0644 "$f"
    mv -f "$f" "$FEED_OUT_DIR/$(basename "$f")"
  done
  info "macOS channel artifacts written to $FEED_OUT_DIR"
}

# ----------------------------
# 5. iOS App Store / TestFlight channel
# ----------------------------
run_ios_channel() {
  info "=== iOS App Store Distribution + TestFlight ==="

  local clang_bin altool_bin
  clang_bin="$(run_clean_env xcrun --find clang)"
  altool_bin="$(run_clean_env xcrun --find altool)"
  [[ -x "$clang_bin" ]] || die "clang not found via xcrun"
  [[ -x "$altool_bin" ]] || die "altool not found via xcrun"

  # Preflight Apple Distribution identity
  local identities
  identities="$(run_clean_env security find-identity -v -p codesigning)"
  python3 - "$identities" "$IOS_DISTRIBUTION_SHA1_NORM" "$APPLE_TEAM_ID" <<'PY'
import re, sys
identities, sha, team = sys.argv[1], sys.argv[2], sys.argv[3]
pattern = rf'^\s*\d+\)\s+{re.escape(sha)}\s+"Apple Distribution:\s+[^\n]+\({re.escape(team)}\)"'
if not re.search(pattern, identities, re.MULTILINE):
    sys.exit("Matching Apple Distribution identity not found in keychain for team")
PY

  # Locate and verify installed provisioning profile by UUID, extract Profile Name
  local profile_name
  profile_name="$(python3 - "$IOS_MAIN_PROFILE_UUID_NORM" "$BUNDLE_ID" "$APPLE_TEAM_ID" "$IOS_DISTRIBUTION_SHA1_NORM" <<'PY'
from datetime import datetime, timezone
import hashlib
from pathlib import Path
import plistlib
import subprocess
import sys

target_uuid, bid, team, cert_sha = sys.argv[1:5]
library = Path.home() / "Library"
dirs = [
    library / "Developer/Xcode/UserData/Provisioning Profiles",
    library / "MobileDevice/Provisioning Profiles",
]
found = None
for d in dirs:
    if not d.is_dir():
        continue
    for p in sorted(d.glob("*.mobileprovision")):
        proc = subprocess.run(["security", "cms", "-D", "-i", str(p)], capture_output=True)
        if proc.returncode != 0:
            continue
        try:
            prof = plistlib.loads(proc.stdout)
        except Exception:
            continue
        if str(prof.get("UUID", "")).upper() == target_uuid:
            if found is not None and found != prof:
                sys.exit(f"Conflicting installed provisioning profiles for UUID {target_uuid}")
            found = prof

if found is None:
    sys.exit(f"Installed provisioning profile not found for UUID {target_uuid}")

ent = found.get("Entitlements", {})
app_id = ent.get("application-identifier", "")
prefix, _, actual_bid = app_id.partition(".")
if actual_bid != bid or prefix not in found.get("ApplicationIdentifierPrefix", []):
    sys.exit(f"Profile application-identifier mismatch: {app_id}")
if found.get("TeamIdentifier") != [team] or ent.get("com.apple.developer.team-identifier") != team:
    sys.exit("Profile TeamIdentifier mismatch")
if "iOS" not in found.get("Platform", []):
    sys.exit("Profile does not include iOS platform")
exp = found["ExpirationDate"]
if exp.tzinfo is None:
    exp = exp.replace(tzinfo=timezone.utc)
if exp <= datetime.now(timezone.utc):
    sys.exit("Provisioning profile is expired")
if ent.get("get-task-allow") is not False or "ProvisionedDevices" in found or found.get("ProvisionsAllDevices"):
    sys.exit("Provisioning profile is not an App Store distribution profile")
if "com.apple.security.application-groups" in ent:
    sys.exit("Ledger iOS provisioning profile must not include App Groups")
cert_match = any(hashlib.sha1(der).hexdigest().upper() == cert_sha for der in found.get("DeveloperCertificates", []))
if not cert_match:
    sys.exit("Provisioning profile does not contain selected Apple Distribution certificate")
name = found.get("Name", "")
if not isinstance(name, str) or not name.strip():
    sys.exit("Provisioning profile is missing Name")
print(name)
PY
)"
  info "Verified iOS App Store provisioning profile: ${profile_name}"

  # Private key signing probe (fail fast if Aqua keychain session cannot access private key)
  local probe_dir="$WORK_DIR/ios-sign-probe"
  mkdir -p "$probe_dir"
  printf 'int main(void) { return 0; }\n' | run_clean_env "$clang_bin" -x c -o "$probe_dir/probe" -
  run_clean_env codesign --force --sign "$IOS_DISTRIBUTION_SHA1_NORM" --timestamp=none "$probe_dir/probe"
  run_clean_env codesign --verify --strict "$probe_dir/probe"
  rm -rf "$probe_dir"

  ensure_xcodeproj

  local ios_archive="$WORK_DIR/Ledger.xcarchive"
  local ios_derived="$WORK_DIR/DerivedData-iOS"
  local ios_build_args=(
    -project "$APPLE_DIR/Ledger.xcodeproj"
    -scheme Ledger
    -configuration Release
    -destination "generic/platform=iOS"
    -derivedDataPath "$ios_derived"
    -clonedSourcePackagesDirPath "$SOURCE_PACKAGES_DIR"
    "PRODUCT_BUNDLE_IDENTIFIER=${BUNDLE_ID}"
    "MARKETING_VERSION=${VERSION}"
    "CURRENT_PROJECT_VERSION=${BUILD_NUMBER}"
    "DEVELOPMENT_TEAM=${APPLE_TEAM_ID}"
    "CODE_SIGN_STYLE=Manual"
    "CODE_SIGNING_ALLOWED=YES"
    "CODE_SIGNING_REQUIRED=YES"
    "CODE_SIGN_IDENTITY=${IOS_DISTRIBUTION_SHA1_NORM}"
    "PROVISIONING_PROFILE_SPECIFIER=${profile_name}"
  )

  info "Validating resolved Ledger iOS Release build settings"
  run_clean_env xcodebuild -showBuildSettings -json "${ios_build_args[@]}" > "$WORK_DIR/ios-settings.json"
  python3 - "$WORK_DIR/ios-settings.json" "$BUNDLE_ID" "$VERSION" "$BUILD_NUMBER" "$APPLE_TEAM_ID" "$IOS_DISTRIBUTION_SHA1_NORM" "$profile_name" <<'PY'
import json, sys
path, bid, ver, build, team, cert, prof_name = sys.argv[1:8]
entries = [e["buildSettings"] for e in json.loads(open(path, encoding="utf-8").read()) if e.get("target") == "Ledger"]
if len(entries) != 1:
    sys.exit("Ledger iOS target build settings not found")
s = entries[0]
expected = {
    "PRODUCT_BUNDLE_IDENTIFIER": bid,
    "MARKETING_VERSION": ver,
    "CURRENT_PROJECT_VERSION": build,
    "DEVELOPMENT_TEAM": team,
    "CODE_SIGN_STYLE": "Manual",
    "CODE_SIGNING_ALLOWED": "YES",
    "CODE_SIGN_IDENTITY": cert,
    "PROVISIONING_PROFILE_SPECIFIER": prof_name,
}
for k, v in expected.items():
    if s.get(k) != v:
        sys.exit(f"Ledger iOS build setting mismatch for {k}: expected '{v}', got '{s.get(k)}'")
PY

  info "Archiving Ledger (generic/platform=iOS Release)"
  run_clean_env xcodebuild archive -jobs 2 -archivePath "$ios_archive" "${ios_build_args[@]}"

  local export_options="$WORK_DIR/ExportOptions.plist"
  python3 - "$export_options" "$APPLE_TEAM_ID" "$IOS_DISTRIBUTION_SHA1_NORM" "$BUNDLE_ID" "$profile_name" <<'PY'
import plistlib, sys
out, team, cert, bid, prof_name = sys.argv[1:6]
opts = {
    "method": "app-store-connect",
    "signingStyle": "manual",
    "destination": "export",
    "manageAppVersionAndBuildNumber": False,
    "teamID": team,
    "signingCertificate": cert,
    "provisioningProfiles": {bid: prof_name},
}
with open(out, "wb") as f:
    plistlib.dump(opts, f)
PY

  local ipa_dir="$WORK_DIR/ipa"
  mkdir -p "$ipa_dir"
  info "Exporting signed IPA via xcodebuild -exportArchive"
  run_clean_env xcodebuild -exportArchive \
    -archivePath "$ios_archive" \
    -exportPath "$ipa_dir" \
    -exportOptionsPlist "$export_options"

  local ipa_path="$ipa_dir/Ledger.ipa"
  [[ -f "$ipa_path" ]] || die "Expected exported IPA missing: $ipa_path"

  # Verify exported IPA signature, Info.plist, entitlements, and embedded provisioning profile
  local verify_dir="$WORK_DIR/verify-ipa"
  mkdir -p "$verify_dir"
  python3 - "$ipa_path" <<'PY'
import stat, sys, zipfile
seen = set()
with zipfile.ZipFile(sys.argv[1]) as zf:
    for item in zf.infolist():
        p = item.filename.rstrip("/")
        if p in seen or any(part in ("", ".", "..") for part in p.split("/")) or "\\" in p or stat.S_ISLNK(item.external_attr >> 16):
            sys.exit(f"Unsafe or unsupported path in IPA: {item.filename}")
        seen.add(p)
PY
  run_clean_env ditto -x -k "$ipa_path" "$verify_dir"
  local ios_app="$verify_dir/Payload/Ledger.app"
  [[ -d "$ios_app" ]] || die "Expected Payload/Ledger.app missing inside IPA"

  run_clean_env codesign --verify --deep --strict -R='anchor apple generic' "$ios_app"
  local ios_sig ios_ent ios_cert_dir ios_prof_plist
  ios_sig="$(run_clean_env codesign --display --verbose=4 "$ios_app" 2>&1)"
  ios_ent="$(run_clean_env codesign --display --entitlements - --xml "$ios_app")"
  ios_cert_dir="$WORK_DIR/ios-cert-check"
  mkdir -p "$ios_cert_dir"
  run_clean_env codesign --display "--extract-certificates=${ios_cert_dir}/cert-" "$ios_app" 2>/dev/null
  ios_prof_plist="$(run_clean_env security cms -D -i "$ios_app/embedded.mobileprovision")"

  python3 - "$ios_app/Info.plist" "$ios_sig" "$ios_ent" "$ios_cert_dir/cert-0" "$ios_prof_plist" "$BUNDLE_ID" "$VERSION" "$BUILD_NUMBER" "$APPLE_TEAM_ID" "$IOS_DISTRIBUTION_SHA1_NORM" "$IOS_MAIN_PROFILE_UUID_NORM" "$ipa_path" <<'PY'
import hashlib, plistlib, sys
plist_path, sig, ent_xml, cert_path, prof_xml, bid, ver, build, team, cert_sha, prof_uuid, ipa_path = sys.argv[1:13]
info = plistlib.loads(open(plist_path, "rb").read())
for k, v in [("CFBundleIdentifier", bid), ("CFBundleShortVersionString", ver), ("CFBundleVersion", build)]:
    if str(info.get(k, "")) != v:
        sys.exit(f"iOS Info.plist mismatch for {k}: expected '{v}', got '{info.get(k)}'")
if info.get("ITSAppUsesNonExemptEncryption") is not False:
    sys.exit("iOS Info.plist must set ITSAppUsesNonExemptEncryption=false")

lines = sig.splitlines()
if f"Identifier={bid}" not in lines or f"TeamIdentifier={team}" not in lines:
    sys.exit("iOS app signature Identifier/TeamIdentifier mismatch")
if not any(line.startswith("Authority=Apple Distribution: ") for line in lines):
    sys.exit("iOS app not signed with Apple Distribution")
leaf_sha = hashlib.sha1(open(cert_path, "rb").read()).hexdigest().upper()
if leaf_sha != cert_sha:
    sys.exit("iOS app leaf signing certificate SHA-1 mismatch")

ent = plistlib.loads(ent_xml.encode("utf-8"))
if ent.get("application-identifier") != f"{team}.{bid}":
    sys.exit("iOS app entitlement application-identifier mismatch")
if ent.get("get-task-allow") is True:
    sys.exit("iOS App Store IPA must not have get-task-allow=true")
if "com.apple.security.application-groups" in ent:
    sys.exit("iOS IPA must not include com.apple.security.application-groups")

prof = plistlib.loads(prof_xml.encode("utf-8"))
if str(prof.get("UUID", "")).upper() != prof_uuid:
    sys.exit("Embedded mobileprovision UUID mismatch")
if "com.apple.security.application-groups" in prof.get("Entitlements", {}):
    sys.exit("Embedded mobileprovision must not include App Groups")

ipa_sha = hashlib.sha256(open(ipa_path, "rb").read()).hexdigest()
print(f"[INFO]  Verified Ledger.ipa sha256={ipa_sha}")
PY
  rm -rf "$verify_dir" "$ios_cert_dir"

  # Stage isolated upload copy and upload via altool
  local upload_dir="$WORK_DIR/upload"
  mkdir -p "$upload_dir"
  local staged_ipa="$upload_dir/Ledger.ipa"
  cp "$ipa_path" "$staged_ipa"

  info "Uploading verified Ledger.ipa to App Store Connect / TestFlight via altool"
  local key_dir
  key_dir="$(cd "$(dirname "$ASC_KEY_PATH")" && pwd -P)"
  if ! API_PRIVATE_KEYS_DIR="$key_dir" "$altool_bin" --upload-app \
    -f "$staged_ipa" -t ios \
    --apiKey "$ASC_API_KEY_ID_VAL" \
    --apiIssuer "$ASC_API_ISSUER_ID_VAL" >"$upload_dir/altool.log" 2>&1; then
    tail -n 40 "$upload_dir/altool.log" >&2 || true
    die "altool --upload-app failed"
  fi
  info "altool upload accepted"

  # Update latest.json preserving existing macos entry if present
  local feed_stage="$WORK_DIR/feed-stage-ios"
  mkdir -p "$feed_stage"
  python3 - "$VERSION" "$BUILD_NUMBER" "$RELEASE_NOTES" "$TESTFLIGHT_URL" "$FEED_OUT_DIR/latest.json" "$feed_stage/latest.json" <<'PY'
from datetime import datetime, timezone
import json
from pathlib import Path
import sys

version, build, notes, tf_url = sys.argv[1:5]
existing_latest = Path(sys.argv[5])
out_latest = Path(sys.argv[6])

manifest = {"schema_version": 1}
if existing_latest.exists():
    raw = existing_latest.read_bytes()
    if not raw.strip():
        sys.exit("Existing latest.json is empty")
    manifest = json.loads(raw)
    if not isinstance(manifest, dict) or manifest.get("schema_version") != 1:
        sys.exit("Existing latest.json has invalid schema_version")

now = datetime.now(timezone.utc).replace(microsecond=0)
timestamp = now.isoformat().replace("+00:00", "Z")
manifest["ios"] = {
    "version": version,
    "build": build,
    "notes": notes,
    "published_at": timestamp,
    "min_os": "17.0",
    "testflight_url": tf_url,
}
manifest["updated_at"] = timestamp
out_latest.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY

  chmod 0644 "$feed_stage/latest.json"
  mv -f "$feed_stage/latest.json" "$FEED_OUT_DIR/latest.json"
  info "iOS channel latest.json updated in $FEED_OUT_DIR"
}

# ----------------------------
# 6. Dispatch selected channel(s)
# ----------------------------
if [[ "$CHANNEL" == "macos-notarize" || "$CHANNEL" == "both" ]]; then
  run_macos_channel
fi

if [[ "$CHANNEL" == "ios-testflight" || "$CHANNEL" == "both" ]]; then
  run_ios_channel
fi

info "Ledger Apple release completed cleanly (channel=${CHANNEL}, version=${VERSION}, build=${BUILD_NUMBER})."
