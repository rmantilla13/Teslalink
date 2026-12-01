#!/usr/bin/env bash
# Archives FZERO and uploads it to App Store Connect (TestFlight), signing automatically.
# Signs and uploads with the Apple ID added in Xcode › Settings › Accounts, or, when both are set,
# with an App Store Connect API key:
#   ASC_KEY_ID     the key's ID (the XXXX in ~/.appstoreconnect/private_keys/AuthKey_XXXX.p8)
#   ASC_ISSUER_ID  your Issuer ID (App Store Connect › Users and Access › Integrations)
# Needs an app record for the bundle ID (com.teslalink.app) in App Store Connect. Bump
# CURRENT_PROJECT_VERSION in Config/App.xcconfig before every upload.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-build/testflight}"
ARCHIVE="$OUT/FZERO.xcarchive"
AUTH=(-allowProvisioningUpdates)
if [ -n "${ASC_KEY_ID:-}" ] && [ -n "${ASC_ISSUER_ID:-}" ]; then
  KEY_PATH="${ASC_KEY_PATH:-$HOME/.appstoreconnect/private_keys/AuthKey_${ASC_KEY_ID}.p8}"
  [ -f "$KEY_PATH" ] || { echo "No API key at $KEY_PATH" >&2; exit 1; }
  AUTH+=(-authenticationKeyPath "$KEY_PATH" -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID")
fi

xcodegen generate
rm -rf "$ARCHIVE"
xcodebuild -project TeslaLink.xcodeproj -scheme TeslaLink -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$ARCHIVE" "${AUTH[@]}" archive

# Nothing private may ride along in the app.
APP="$ARCHIVE/Products/Applications/TeslaLink.app"
if find "$APP" \( -name '*.pem' -o -name '*.p8' -o -name '*.xcconfig' \) | grep -q .; then
  echo "Refusing to upload: key or config files found inside the app." >&2; exit 1
fi

xcodebuild -exportArchive -archivePath "$ARCHIVE" -exportPath "$OUT/export" \
  -exportOptionsPlist Config/ExportOptions-TestFlight.plist "${AUTH[@]}"
echo "Uploaded. The build appears in App Store Connect › TestFlight after Apple finishes processing it."
