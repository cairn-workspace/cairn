cask "cairn" do
  arch arm: "aarch64", intel: "x86_64"

  version "0.1.9268"
  sha256 arm:   "8efd34543ef1d6cb0432204b5245771594d7653c3260b0b039be8e7e7dc532fb",
         intel: "2db5494d250e151acc5bbf50a0508f190e16f01d90684a62fc3bea2336d40332"

  url "https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/Cairn-#{version}-macos-#{arch}.tar.gz"
  name "Cairn"
  desc "Open-source desktop workspace for coding agents with compounding memory"
  homepage "https://cairne.org"

  auto_updates true
  depends_on macos: ">= :sonoma"

  app "Cairn.app"

  caveats <<~EOS
    Cairn is not notarized with Apple yet. To install without a Gatekeeper prompt:
      HOMEBREW_CASK_OPTS="--no-quarantine" brew install --cask cairn-workspace/tap/cairn

    If you already installed it and macOS blocks the first launch, run:
      xattr -cr /Applications/Cairn.app
    or open System Settings -> Privacy & Security -> Open Anyway.
  EOS
end
