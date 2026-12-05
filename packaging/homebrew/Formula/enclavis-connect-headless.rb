class EnclavisConnectHeadless < Formula
  desc "Enclavis Connect with no window, for a server or a team"
  homepage "https://enclavis.io/"
  version "@VERSION@"
  license "MIT"

  on_macos do
    on_arm do
      url "@DOWNLOAD_BASE@/enclavis-connect-#{version}-darwin-arm64.tar.gz"
      sha256 "@SHA256_DARWIN_ARM64@"
    end
    on_intel do
      url "@DOWNLOAD_BASE@/enclavis-connect-#{version}-darwin-x64.tar.gz"
      sha256 "@SHA256_DARWIN_X64@"
    end
  end

  on_linux do
    on_arm do
      url "@DOWNLOAD_BASE@/enclavis-connect-#{version}-linux-arm64.tar.gz"
      sha256 "@SHA256_LINUX_ARM64@"
    end
    on_intel do
      url "@DOWNLOAD_BASE@/enclavis-connect-#{version}-linux-x64.tar.gz"
      sha256 "@SHA256_LINUX_X64@"
    end
  end

  conflicts_with "connect", because: "both install a `connect` binary"

  def install
    libexec.install Dir["*"]
    bin.install_symlink libexec/"bin/enclavis-connect", libexec/"bin/connect"
    bin.install_symlink libexec/"connectd" => "enclavis-connectd"
  end

  test do
    assert_match "Usage: connect", shell_output("#{bin}/connect --help 2>&1", 2)
  end
end
