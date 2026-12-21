# Signing the Mac app for push notifications

An ordinary `npm run build` makes an ad-hoc signed app: it works, but macOS will not give it a push token.
Push needs three things that all name the same app (`uk.aivory.desktop`, team `UU469FJ5K2`):

1. An App ID `uk.aivory.desktop` with **Push Notifications** switched on (developer.apple.com → Identifiers).
2. A provisioning profile for it, saved here as `aivory-mac.provisionprofile` (not committed):
   - **Developer ID** profile, for the app you hand out → entitlement `production` (the default in `Entitlements.plist`).
   - **Mac App Development** profile, for trying it on your own Mac → entitlement `development`; change
     `com.apple.developer.aps-environment` in `Entitlements.plist` for that build and set `AIVORY_PUSH_ENV=sandbox`.
3. A signing certificate that belongs to the profile (`Developer ID Application: …` or `Apple Development: …`).

Build:

```bash
cd desktop/aivory-mac
APPLE_SIGNING_IDENTITY="Developer ID Application: <name> (UU469FJ5K2)" \
  npx tauri build --bundles app --config src-tauri/tauri.push.conf.json
```

Check it: `codesign -d --entitlements :- src-tauri/target/release/bundle/macos/Aivory.app` must list
`com.apple.developer.aps-environment`, and `Contents/embedded.provisionprofile` must exist.
A build for other people also has to be notarized (`APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`).

The backend addresses the Mac app with `APNS_TOPIC_MACOS` (default `uk.aivory.desktop`).
