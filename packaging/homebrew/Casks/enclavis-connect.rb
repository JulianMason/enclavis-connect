cask "enclavis-connect" do
  arch arm: "arm64", intel: "x64"

  version "@VERSION@"
  sha256 arm:   "@SHA256_MACOS_ARM64@",
         intel: "@SHA256_MACOS_X64@"

  url "@DOWNLOAD_BASE@/Enclavis-Connect-#{version}-macos-#{arch}.dmg"
  name "Enclavis Connect"
  desc "Governed tools and models for AI agents"
  homepage "https://enclavis.io/"

  auto_updates true
  depends_on macos: :sonoma

  app "Enclavis Connect.app"

  uninstall launchctl: "com.enclavis.connect.connectd",
            quit:      "com.enclavis.connect"

  zap trash: [
    "~/Library/Application Support/Enclavis Connect",
    "~/Library/Caches/com.enclavis.connect",
    "~/Library/Preferences/com.enclavis.connect.plist",
  ]

  caveats <<~EOS
    Apple does not notarise Enclavis Connect. The first time you open it, macOS stops it.
    Open System Settings, click Privacy & Security, then click Open Anyway next to
    Enclavis Connect. You do this once.
  EOS
end
