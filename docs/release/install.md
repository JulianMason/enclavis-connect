# Installing an Enclavis Connect website release

The current release is an unsigned developer preview: an ad hoc signed macOS arm64 DMG. A signed and notarized download is coming. This preview has no Apple Developer ID signature, no notarization, no App Store distribution and no separate updater service.

## DMG

1. Download the exact `Enclavis-Connect-<version>-macos-arm64.dmg` and `checksums-sha256.txt` files from the GitHub website release.
2. Verify the DMG SHA-256 against the checksum file before opening it.
3. Open the DMG and drag Enclavis Connect to Applications. Because this is an ad-hoc download, right-click the app in Finder and choose **Open**, then choose **Open** again in the Gatekeeper dialog.

## CLI tarball

The npm package is not published yet. The preview build produces a local tarball. On macOS arm64 with Node 24.19.x, install it from a repo checkout after `pnpm run release:preview`:

```sh
npm install -g ./artifacts/enclavis-connect-<version>.tgz
enclavis-connect
```

The package has no postinstall action. It installs the immutable Connect daemon into Connect-owned application data when the CLI is first used.

## Updates

Use the in-product **Update** button. Herdr updates use Herdr's owner and verified release manifest; vendor-owned agents open the vendor's update journey and re-inspect the result; Connect-managed agents use Connect's verified staging, activation and rollback path. The preview release does not silently replace an active agent or create a second updater state machine.
