# Mintlayer Nexus — Desktop Code Signing & Notarization Guide

[desktop.yml](.github/workflows/desktop.yml) automatically signs and notarizes macOS `.dmg` and Windows `.exe` artifacts as soon as the corresponding GitHub Repository Secrets / Variables are configured (and gracefully produces unsigned builds while secrets are unset).

---

## 1. Windows (`-setup.exe` & Portable `.zip`) — SignPath Foundation (Free OSS)

Once SignPath Foundation approves the application:

1. **In the SignPath Dashboard (`app.signpath.io`):**
   - Link `https://github.com/mintlayer/mintlayer-nexus` as a **Trusted Build System**.
   - Create project slug `mintlayer-nexus` with policies `test-signing` (for `-rc*` tags / manual runs) and `release-signing` (for stable `vX.Y.Z` tags).
   - Create a CI user / connector with **Submitter** permissions and copy its **API Token**.

2. **In GitHub (`Settings -> Secrets and variables -> Actions`):**
   - **Repository Secret:**
     - `SIGNPATH_API_TOKEN`: SignPath CI user API token
   - **Repository Variables:**
     - `SIGNPATH_ORGANIZATION_ID`: SignPath Organization UUID
     - `SIGNPATH_PROJECT_SLUG`: `mintlayer-nexus` *(optional, defaults to `mintlayer-nexus`)*
     - `SIGNPATH_ARTIFACT_CONFIG`: *(optional artifact configuration slug if multiple configs exist)*
     - `SIGNPATH_SIGNING_POLICY`: *(optional override; defaults automatically to `test-signing` on `-rc*` / dispatch builds and `release-signing` on stable `vX.Y.Z` tags)*

3. **Stage 2 Download Page Attribution (Required by SignPath before unlocking `release-signing`):**
   Add this attribution block to `deploy/index.html` (`https://get.mintlayer.org`):
   > Free Windows code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

*(Fallback: [desktop/scripts/windows-sign.ps1](scripts/windows-sign.ps1) also supports Microsoft Azure Trusted Signing via `AZURE_SIGNING_ENDPOINT` / `AZURE_SIGNING_ACCOUNT` / `AZURE_SIGNING_CERT_PROFILE` or a PKCS#12 cert via `WINDOWS_CERTIFICATE_PFX_BASE64`.)*

---

## 2. macOS (`.dmg` & `.app` + Embedded Sidecars) — Apple Developer ID & Notarization

Uses your existing **Apple Developer Program** account (`Developer ID Application` certificate + App Store Connect API Key):

1. **Export `Developer ID Application` Certificate (`.p12`):**
   - In macOS **Keychain Access**, select your `Developer ID Application: <Team Name> (<TEAM_ID>)` certificate + private key, export as `cert.p12` with a strong export password, and base64-encode it:
     ```bash
     base64 -i cert.p12 | pbcopy
     ```
2. **Create an App Store Connect API Key (`.p8`) for Automated Notarization:**
   - Go to **App Store Connect -> Users and Access -> Integrations -> App Store Connect API (Team Keys)**, generate a key with **Developer** access, note the **Key ID** and **Issuer ID**, and base64-encode `AuthKey_<KEY_ID>.p8`:
     ```bash
     base64 -i AuthKey_XXXXXXXXXX.p8 | pbcopy
     ```
3. **Add GitHub Repository Secrets (`Settings -> Secrets and variables -> Actions`):**
   - `APPLE_CERTIFICATE`: base64 contents of `cert.p12`
   - `APPLE_CERTIFICATE_PASSWORD`: export password used for `cert.p12`
   - `APPLE_SIGNING_IDENTITY`: e.g. `Developer ID Application: RBB S.r.l. (TEAMID1234)`
   - `APPLE_API_KEY`: 10-character App Store Connect Key ID
   - `APPLE_API_ISSUER`: App Store Connect Issuer UUID
   - `APPLE_API_KEY_BASE64`: base64 contents of `AuthKey_<KEY_ID>.p8`

> **Note:** [desktop/entitlements.plist](entitlements.plist) is already wired into [desktop/tauri.conf.json](tauri.conf.json) so the bundled Node.js 22 sidecar (V8 JIT + Mintlayer WebAssembly crypto wrappers) and unpacked PostgreSQL runtime execute cleanly under Apple's Hardened Runtime.

---

## 3. Tauri In-App Updater Signatures (Optional, Free Ed25519)

To sign `.sig` update bundles for `tauri-plugin-updater`:
```bash
cd desktop && cargo tauri signer generate -w ~/.tauri/mintlayer-nexus.key
```
- Put the generated **public key** in `desktop/tauri.conf.json` (`plugins.updater.pubkey`).
- Add `TAURI_SIGNING_PRIVATE_KEY` (contents of `~/.tauri/mintlayer-nexus.key`) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` to GitHub Secrets.

---

## 4. Enforcing Fail-Closed Signing on Stable Releases

Once both Windows (SignPath) and macOS (Apple Developer ID) secrets are verified on an `-rc*` tag, set Repository Variable:
- `REQUIRE_RELEASE_SIGNING` = `true`

With `REQUIRE_RELEASE_SIGNING=true`, any stable `vX.Y.Z` tag build will **abort immediately** if either macOS notarization or Windows signing is missing or misconfigured.
