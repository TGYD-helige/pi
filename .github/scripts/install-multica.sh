#!/usr/bin/env bash
set -euo pipefail
mkdir -p "$HOME/.local/bin"
echo "$HOME/.local/bin" >> "$GITHUB_PATH"
export PATH="$HOME/.local/bin:$PATH"
archive="${RUNNER_TEMP}/multica.tar.gz"
curl -fsSL \
  https://github.com/multica-ai/multica/releases/download/v0.4.15/multica-cli-0.4.15-linux-amd64.tar.gz \
  -o "$archive"
echo "a7e6db95d24b8fb679c0d46d8756e0a324d5231a249fd1393e9f15a17f80e2aa  $archive" |
  sha256sum -c -
tar -xzf "$archive" -C "$HOME/.local/bin" multica
chmod 0755 "$HOME/.local/bin/multica"
multica --version
