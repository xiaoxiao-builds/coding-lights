cask "coding-lights" do
  arch arm: "arm64"

  version "1.0.0"
  sha256 "REPLACE_WITH_RELEASE_DMG_SHA256"

  url "https://github.com/xiaoxiao-builds/coding-lights/releases/download/v#{version}/Coding-Lights-#{version}-#{arch}.dmg"
  name "Coding Lights"
  desc "Local desktop traffic-light indicator for concurrent AI coding agents"
  homepage "https://github.com/xiaoxiao-builds/coding-lights"

  depends_on arch: :arm64
  depends_on macos: ">= :ventura"

  app "Coding Lights.app"

  caveats <<~EOS
    v#{version} is ad-hoc signed rather than Apple Developer notarized.
    If macOS blocks the first launch, run:
      xattr -dr com.apple.quarantine "/Applications/Coding Lights.app"

    Upgrades automatically refresh Coding Lights's managed native helper on
    next launch without modifying your Claude, Codex, Cursor, or Antigravity
    configuration files.
  EOS
end
