# Installing an Enclavis Connect website release

P8.2 distributes an unsigned/ad-hoc macOS arm64 DMG and an npm package from a GitHub website release. It is not an Apple Developer ID signed or notarized release, has no App Store distribution, and does not add a separate updater service.

## DMG

1. Download the exact `Enclavis-Connect-<version>-macos-arm64.dmg` and `checksums-sha256.txt` files from the GitHub website release.
2. Verify the DMG SHA-256 against the checksum file before opening it.
3. Open the DMG and drag Enclavis Connect to Applications. Because this is an ad-hoc download, right-click the app in Finder and choose **Open**, then choose **Open** again in the Gatekeeper dialog.

## npm

On macOS arm64 with Node 24.19.x:

```sh
npm install enclavis-connect@0.1.0-c3.16
# or run the published CLI without a global install
npx --yes enclavis-connect@0.1.0-c3.16
```

The package has no postinstall action. It installs the immutable Connect daemon into Connect-owned application data when the CLI is first used.

## Updates

Use the in-product **Update** button. Herdr updates use Herdr's owner and verified release manifest; vendor-owned agents open the vendor's update journey and re-inspect the result; Connect-managed agents use Connect's verified staging, activation and rollback path. The website and npm release do not silently replace an active agent or create a second updater state machine.
