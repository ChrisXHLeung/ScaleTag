#!/usr/bin/env bash
(
  # This is the only top-level command. Bash must read its closing ')' before
  # running anything, so an interrupted pipe cannot run a partial installer.
  set -u
  umask 077

  fail() {
    printf 'Secrex install: %s\n' "$*" >&2
    exit 1
  }

  archive=
  staged=
  cleanup() {
    local status=$?
    if [[ -n "$archive" ]] && ! rm -f -- "$archive"; then
      printf 'Secrex install: could not remove the temporary archive.\n' >&2
      status=1
    fi
    if [[ -n "$staged" ]] && ! rm -f -- "$staged"; then
      printf 'Secrex install: could not remove the staged executable.\n' >&2
      status=1
    fi
    exit "$status"
  }
  trap cleanup EXIT
  trap 'fail "interrupted."' HUP INT TERM

  release=secrex-cli-8cffe90911de
  os=$(uname -s) || fail 'could not detect the operating system.'
  arch=$(uname -m) || fail 'could not detect the machine architecture.'
  # Pinned digests from GitHub's release asset metadata, cross-checked with
  # SHA256SUMS.txt and the actual bytes of each downloaded archive.
  case "$os:$arch" in
    Linux:x86_64|Linux:amd64)
      asset="$release-linux-amd64.tar.gz"
      expected=5bae6764c9f53e615141ceebaa847ab3adfda8a700a5ea60aa1300306f396188
      checksum=(sha256sum)
      replace=(mv -fT)
      ;;
    Darwin:arm64)
      asset="$release-darwin-arm64.tar.gz"
      expected=cc05966fd3571287b483b5d7d7238dc01a44b3ea3d25420dd74f527d8826c31f
      checksum=(shasum -a 256)
      replace=(mv -fh)
      ;;
    *)
      fail "unsupported platform ($os $arch). This installer supports Linux x64 and macOS arm64. For native Windows x64 use the ZIP at https://scaletag.top/secrex."
      ;;
  esac

  [[ "${HOME:-}" == /* ]] || fail 'HOME must be an absolute path.'
  install_dir="$HOME/.local/bin"
  target="$install_dir/secrex"
  command -v curl >/dev/null || fail 'curl must be installed and on PATH.'
  command -v "${checksum[0]}" >/dev/null || fail "${checksum[0]} is required to verify the download."
  command -v tar >/dev/null || fail 'tar is required to extract the download.'
  mkdir -p -- "$install_dir" || fail 'could not create the installation directory.'

  archive=$(mktemp "$install_dir/.secrex-archive.XXXXXXXX") || fail 'could not create the temporary archive.'
  download="https://github.com/ChrisXHLeung/ScaleTag/releases/download/$release/$asset"
  curl --disable --fail --silent --show-error --location --proto '=https' \
    --proto-redir '=https' --connect-timeout 15 --max-time 120 \
    --output "$archive" "$download" || fail 'could not download the release archive.'
  actual=$("${checksum[@]}" < "$archive") || fail 'could not calculate SHA-256.'
  [[ "${actual%% *}" == "$expected" ]] || fail 'SHA-256 mismatch; the archive was not extracted or installed.'

  # Stage on the destination filesystem. Extract only the known binary to
  # stdout; archive entries do not control any filesystem paths here.
  staged=$(mktemp "$install_dir/.secrex-new.XXXXXXXX") || fail 'could not stage the executable.'
  tar -xOzf "$archive" secrex > "$staged" || fail 'could not extract the executable.'
  [[ -s "$staged" ]] || fail 'the release executable is empty.'
  chmod 0755 -- "$staged" || fail 'could not set executable permissions.'
  rm -f -- "$archive" || fail 'could not remove the temporary archive.'
  archive=

  if [[ -L "$target" || ( -e "$target" && ! -f "$target" ) ]]; then
    fail "refusing to replace a symlink or non-regular file at $target."
  fi
  "${replace[@]}" -- "$staged" "$target" || fail "could not replace $target."
  staged=

  printf 'Installed Secrex at %s\n' "$target"
  case ":${PATH:-}:" in
    *":$install_dir:"*) ;;
    *) printf 'Add %s to PATH before running secrex.\n' "$install_dir" ;;
  esac
)
