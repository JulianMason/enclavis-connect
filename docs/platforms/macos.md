# Connect on a Mac

Connect runs on macOS 14 or later, with Apple silicon or an Intel chip. Apple does not notarize Connect. So when you download it with a browser, your Mac stops it the first time and you allow it once. The one line install has no such step.

## The easiest way: one line

1. Open Terminal: press Command and Space, type `Terminal`, press Return.
2. Paste this line and press Return:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/JulianMason/enclavis-connect/main/scripts/install.sh | sh
   ```

3. Connect opens. You are done.

The line runs `scripts/install.sh`. It checks that the release's `SHA256SUMS` is signed with the Enclavis release key, downloads the DMG for your chip and checks it against `SHA256SUMS`. If any check fails, it stops and installs nothing. It puts the app in `/Applications`, or in `~/Applications` when this account cannot write there, and opens it. It asks for no password and changes no security setting. A file that `curl` downloads has no quarantine mark, so your Mac does not stop the app. Run the line again at any time: it installs a newer release, or says the current one is already there.

## With the download page

1. On the download page (`docs/site/download/`), click **Download for Mac**.
2. Open the download. Drag **Enclavis Connect** to **Applications**.
3. Open Enclavis Connect from Applications. Your Mac says it could not verify it. Click **Done**.
4. Open System Settings, then **Privacy & Security**. The page has a button that opens it.
5. Scroll down to **Security** and click **Open Anyway**.
6. Click **Open Anyway** again and enter your Mac password.

**Open Anyway** shows for about an hour after step 3. If it is gone, do step 3 again. You do these steps only once. See `docs/release/install.md` for every detail.

## Updates

Connect updates itself, and an update does not stop at the block again. The daemon downloads the new DMG itself, so the file has no quarantine mark. It checks the SHA-256 and the update signature, and it checks that the new app has the same signer as the old one. It does not update an app that runs straight from the DMG, so move the app to Applications first.

## Set up this computer

The Enclavis web reaches your Mac through the Enclavis runner. Connect sets it up when you click **Set up this computer** in the Connect menu, and once when the menu starts.

If your Mac has no `enclavis` command, Connect installs the runner first:

1. It downloads the runner pinned for your Mac, over HTTPS only.
2. It checks the SHA-256 before it unpacks anything. On a mismatch it stops and keeps nothing.
3. It unpacks the runner in its own data folder, in `runner/<version>/enclavis-runner`. It refuses a file or link that points outside that folder.
4. It links `~/.local/bin/enclavis` to the runner. If `~/.local/bin/enclavis` is already there and is not Connect's own link, Connect leaves it alone.
5. If the runner's own folder, `~/.enclavis/runtime/versions/<version>`, holds that version from an older install elsewhere, Connect runs `enclavis service uninstall` and renames that folder to `<version>.replaced-<time>`. It never deletes it.
6. It runs `enclavis service install`, which starts the runner.

Keep the folder in Connect's data folder. The runner runs from it.

Connect tries once each time the runner is not ready. If the try fails, restart Connect to try again.

Connect downloads only a pinned runner. Apple silicon Macs have one. On an Intel Mac, Connect says: "The Enclavis runner is not available for this Mac yet."
