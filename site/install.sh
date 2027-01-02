#!/usr/bin/env sh
# Install or update continues on Linux / macOS
# Usage:
#   curl -fsSL https://ankitsamaddar.github.io/cli-continues/install.sh | sh
# Optional environment variables:
#   CONTINUES_VERSION     Pin a specific tag (e.g. "v5.2.4")
#   CONTINUES_INSTALL_DIR Override install dir (default: "$HOME/.local/bin")
#   CONTINUES_FORCE       Set to "1" to reinstall even if already on latest

set -eu

REPO="ankitsamaddar/cli-continues"
INSTALL_DIR="${CONTINUES_INSTALL_DIR:-$HOME/.local/bin}"
FORCE="${CONTINUES_FORCE:-0}"
TAG="${CONTINUES_VERSION:-}"

normalize_version() {
  printf '%s' "$1" | sed 's/^[vV]//' | tr -d '[:space:]'
}

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: required command '$1' not found." >&2
    exit 1
  fi
}

need_cmd curl
need_cmd tar

OS=$(uname -s | tr '[:upper:]' '[:lower:]')
ARCH=$(uname -m)

case "$OS" in
  linux)  PLAT="linux" ;;
  darwin) PLAT="darwin" ;;
  *)
    echo "Error: unsupported OS '$OS'. For Windows, run:" >&2
    echo "  irm https://ankitsamaddar.github.io/cli-continues/install.ps1 | iex" >&2
    exit 1
    ;;
esac

case "$ARCH" in
  x86_64|amd64)   CPU="x64" ;;
  aarch64|arm64)  CPU="arm64" ;;
  *)
    echo "Error: unsupported architecture '$ARCH'." >&2
    exit 1
    ;;
esac

ASSET="continues-${PLAT}-${CPU}.tar.gz"

if [ -z "$TAG" ]; then
  echo "Checking latest release for $REPO..."
  TAG=$(curl -fsSL -H "Accept: application/vnd.github+json" -H "User-Agent: continues-installer" \
    "https://api.github.com/repos/${REPO}/releases/latest" \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
    | head -n 1)
fi

if [ -z "$TAG" ]; then
  echo "Error: could not determine latest release tag for $REPO." >&2
  exit 1
fi

TARGET_VERSION=$(normalize_version "$TAG")
BIN_PATH="${INSTALL_DIR}/continues"
ALIAS_PATH="${INSTALL_DIR}/cont"

EXISTING_VERSION=""
if [ -x "$BIN_PATH" ]; then
  RAW_VER=$("$BIN_PATH" --version 2>/dev/null | head -n 1 || true)
  EXISTING_VERSION=$(normalize_version "$RAW_VER")
fi

if [ -n "$EXISTING_VERSION" ] && [ "$EXISTING_VERSION" = "$TARGET_VERSION" ] && [ "$FORCE" != "1" ]; then
  echo "continues v${EXISTING_VERSION} is already installed and up to date at ${BIN_PATH}."
  echo "Run with CONTINUES_FORCE=1 to reinstall."
  exit 0
fi

if [ -n "$EXISTING_VERSION" ]; then
  echo "Updating continues: v${EXISTING_VERSION} -> v${TARGET_VERSION}"
else
  echo "Installing continues v${TARGET_VERSION} -> ${BIN_PATH}"
fi

TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
echo "Downloading ${ASSET} (${TAG})..."
curl -fL --progress-bar "${BASE_URL}/${ASSET}" -o "${TMP_DIR}/${ASSET}"
curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "${TMP_DIR}/SHA256SUMS.txt"

EXPECTED=$(tr -d '\r' < "${TMP_DIR}/SHA256SUMS.txt" | awk -v a="$ASSET" '$2 == a || $2 == "*" a {print tolower($1); exit}')
if [ -z "$EXPECTED" ]; then
  echo "Error: could not find SHA-256 entry for ${ASSET} in SHA256SUMS.txt." >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL=$(sha256sum "${TMP_DIR}/${ASSET}" | awk '{print tolower($1)}')
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL=$(shasum -a 256 "${TMP_DIR}/${ASSET}" | awk '{print tolower($1)}')
elif command -v openssl >/dev/null 2>&1; then
  ACTUAL=$(openssl dgst -sha256 "${TMP_DIR}/${ASSET}" | awk '{print tolower($NF)}')
else
  echo "Warning: sha256sum/shasum/openssl not found; skipping checksum verification." >&2
  ACTUAL="$EXPECTED"
fi

if [ "$EXPECTED" != "$ACTUAL" ]; then
  echo "Error: SHA-256 mismatch for ${ASSET}!" >&2
  echo "  expected: ${EXPECTED}" >&2
  echo "  actual:   ${ACTUAL}" >&2
  exit 1
fi
echo "SHA-256 verified."

echo "Extracting ${ASSET}..."
tar -xzf "${TMP_DIR}/${ASSET}" -C "${TMP_DIR}"
if [ ! -f "${TMP_DIR}/continues" ]; then
  echo "Error: archive ${ASSET} did not contain 'continues'." >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
chmod +x "${TMP_DIR}/continues"
mv -f "${TMP_DIR}/continues" "$BIN_PATH"
ln -sf continues "$ALIAS_PATH"

case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    echo ""
    echo "Note: ${INSTALL_DIR} is not on your PATH. Add it to your shell profile:"
    echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac

if [ -n "$EXISTING_VERSION" ]; then
  echo "Updated continues to v${TARGET_VERSION}!"
else
  echo "Installed continues v${TARGET_VERSION}!"
fi
echo "Run: continues --help  (or: cont --help)"
