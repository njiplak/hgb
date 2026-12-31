#!/usr/bin/env sh
# Installs hgb on Apple Silicon Macs:
#   curl -fsSL https://raw.githubusercontent.com/njiplak/hgb/main/install.sh | sh
set -eu

REPO=njiplak/hgb
# What the released binary is built for.
MIN_MACOS=15

usage() {
  cat <<'EOF'
usage: install.sh [options]

  --version TAG   release to install, such as v0.1.0 (default: $HGB_VERSION, else the latest)
  --prefix DIR    where hgb goes: DIR/bin/hgb and DIR/share/hgb (default: $HGB_PREFIX, else ~/.hgb)
  --bin-dir DIR   where to link hgb from (default: ~/.local/bin)
  --archive PATH  install a local hgb-*-darwin-arm64.tar.gz; checked against the
                  <archive>.sha256 or SHA256SUMS.txt next to it
  --from-source   build with the Blood compiler, from this checkout or a fresh clone
  --help          show this help

From a pipe, options go after `sh -s --`:
  curl -fsSL https://raw.githubusercontent.com/njiplak/hgb/main/install.sh | sh -s -- --prefix ~/tools/hgb
EOF
}

say() { printf '%s\n' "$*"; }
warn() { printf 'hgb-install: warning: %s\n' "$*" >&2; }
die() { printf 'hgb-install: %s\n' "$*" >&2; exit 1; }

suggest_source() {
  cat >&2 <<EOF
To build it yourself instead (needs git and the Blood compiler, https://blood-lang.org):
  curl -fsSL https://raw.githubusercontent.com/$REPO/main/install.sh | sh -s -- --from-source
or, from a clone of the repository:
  sh install.sh --from-source
EOF
}

# Removes temporary files, and puts the old installation back when a swap was cut short.
cleanup() {
  status=$?
  trap - EXIT
  if [ -n "$old_share" ] && [ -d "$old_share" ]; then
    rm -rf -- "$prefix/share/hgb"
    mv -- "$old_share" "$prefix/share/hgb" || warn "the previous files are in $old_share"
  fi
  [ -z "$stage" ] || [ -d "$stage/old-share" ] || rm -rf -- "$stage"
  [ -z "$work" ] || rm -rf -- "$work"
  exit "$status"
}

check_host() {
  os=$(uname -s)
  arch=$(uname -m)
  # A shell under Rosetta says x86_64 on Apple Silicon too.
  if [ "$os" = Darwin ] && [ "$arch" = x86_64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
    arch=arm64
  fi
  if [ "$os" != Darwin ] || [ "$arch" != arm64 ]; then
    die "hgb only runs on macOS on Apple Silicon today, and this is $os $arch.
It encodes video with Apple's VideoToolbox, and only arm64 binaries are built."
  fi
  macos=$(sw_vers -productVersion)
  if [ "${macos%%.*}" -lt "$MIN_MACOS" ]; then die "hgb needs macOS $MIN_MACOS or later, and this is macOS $macos"; fi
}

# fetch URL FILE: prints the HTTP status, 000 without a connection.
fetch() {
  curl -sSL --proto '=https' --tlsv1.2 --retry 3 --connect-timeout 30 -o "$2" -w '%{http_code}' -- "$1" || true
}

latest_version() {
  code=$(fetch "https://api.github.com/repos/$REPO/releases/latest" "$work/latest.json")
  case $code in
    200) ;;
    404)
      printf 'hgb-install: %s\n' "github.com/$REPO has no public release yet (or the repository is private)." >&2
      suggest_source
      exit 1 ;;
    403|429) die "GitHub's API limit is used up for now (HTTP $code); try later or pass --version TAG" ;;
    *) die "cannot ask GitHub for the latest release (HTTP $code); try again or pass --version TAG" ;;
  esac
  version=$(sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' "$work/latest.json" | head -n 1)
  [ -n "$version" ] || die "GitHub's answer names no release; pass --version TAG"
}

# Makes "v1.2.3" of "1.2.3", and refuses anything that is no version.
check_version() {
  version=v${version#v}
  case $version in
    v[0-9]*.[0-9]*.[0-9]*) ;;
    *) die "not a version: $version" ;;
  esac
  case $version in *[!0-9A-Za-z.+-]*) die "not a version: $version" ;; esac
}

download() {
  [ -n "$version" ] || latest_version
  check_version
  file="hgb-$version-darwin-arm64.tar.gz"
  base="https://github.com/$REPO/releases/download/$version"
  say "Downloading $file"
  for asset in "$file" SHA256SUMS.txt; do
    code=$(fetch "$base/$asset" "$work/$asset")
    case $code in
      200) ;;
      404)
        printf 'hgb-install: %s\n' "release $version of github.com/$REPO has no $asset (or the repository is private)." >&2
        suggest_source
        exit 1 ;;
      *) die "cannot download $base/$asset (HTTP $code)" ;;
    esac
  done
  archive="$work/$file"
  verify "$work/SHA256SUMS.txt"
}

# verify SUMS: checks $archive against its line in SUMS.
verify() {
  want=$(awk -v name="$(basename -- "$archive")" '$2 == name || $2 == "*" name { print $1; exit }' "$1")
  [ -n "$want" ] || die "$1 has no checksum for $(basename -- "$archive")"
  got=$(shasum -a 256 < "$archive" | cut -d ' ' -f 1)
  [ "$got" = "$want" ] || die "the checksum of $(basename -- "$archive") is wrong; nothing was installed
  expected $want
  got      $got"
  say "SHA-256 verified"
}

verify_local() {
  [ -f "$archive" ] || die "no archive at $archive"
  if [ -f "$archive.sha256" ]; then
    verify "$archive.sha256"
  elif [ -f "$(dirname -- "$archive")/SHA256SUMS.txt" ]; then
    verify "$(dirname -- "$archive")/SHA256SUMS.txt"
  else
    warn "no checksum next to $archive, so it is not verified"
  fi
}

is_checkout() {
  [ -f "$1/scripts/package-release.sh" ] && grep -q 'name: "hgb"' "$1/package.blood" 2>/dev/null
}

build() {
  if ! command -v blood >/dev/null 2>&1 && [ ! -x "$HOME/.blood/bin/blood" ]; then
    die "--from-source needs the Blood compiler. Install it, then run this again:
  curl -fsSL https://blood-lang.org/install.sh | sh"
  fi
  # From a pipe, $0 is the shell and only the current folder can be a checkout.
  here=$(dirname -- "$0")
  if [ -n "$version" ]; then
    # A chosen version is not whatever is checked out here.
    check_version
    source=''
  elif is_checkout "$here"; then
    source=$here
  elif is_checkout .; then
    source=.
  else
    source=''
  fi
  if [ -z "$source" ]; then
    command -v git >/dev/null 2>&1 || die "--from-source needs git to clone the repository"
    source="$work/source"
    say "Cloning github.com/$REPO"
    git clone --quiet --depth 1 ${version:+--branch "$version"} "https://github.com/$REPO.git" "$source" ||
      die "cannot clone github.com/$REPO${version:+ at $version}; if it is private, clone it yourself and run install.sh --from-source there"
    is_checkout "$source" || die "${version:-main} is too old to be installed by this script"
  fi
  say "Building hgb from source"
  bash "$source/scripts/package-release.sh" --out-dir "$work/dist"
  for archive in "$work"/dist/hgb-*-darwin-arm64.tar.gz; do :; done
  verify "$work/dist/SHA256SUMS.txt"
}

# Unpacks next to the destination, tries the new binary, and only then replaces the old files.
install_archive() {
  tar -tzf "$archive" > "$work/members" || die "$archive is not a .tar.gz archive"
  if grep -Eq '^/|(^|/)\.\.(/|$)' "$work/members"; then die "$archive has unsafe paths"; fi
  mkdir -p -- "$prefix/bin" "$prefix/share"
  prefix=$(cd -- "$prefix" && pwd)
  stage=$(mktemp -d "$prefix/.hgb-install.XXXXXX")
  tar -xzf "$archive" -C "$stage" --strip-components 1
  for file in bin/hgb share/hgb/js/bundle.mjs share/hgb/js/mc/bundle.mjs share/hgb/fonts/Inter_400Regular.ttf \
    share/hgb/assets/fonts/InterVariable.ttf LICENSE README.md; do
    [ -f "$stage/$file" ] || die "$archive has no $file"
  done
  "$stage/bin/hgb" --version >/dev/null || die "the new hgb does not start; nothing was replaced"
  # Kept below share/hgb: the prefix may be shared with other programs.
  mv -- "$stage/LICENSE" "$stage/README.md" "$stage/share/hgb/"

  if [ -e "$prefix/share/hgb" ]; then
    old_share="$stage/old-share"
    mv -- "$prefix/share/hgb" "$old_share"
  fi
  mv -- "$stage/share/hgb" "$prefix/share/hgb"
  mv -f -- "$stage/bin/hgb" "$prefix/bin/hgb"
  old_share=''
  rm -rf -- "$stage"
  stage=''
}

# Links $bin_dir/hgb to the installed binary. Never replaces a real file.
link_binary() {
  command_path="$prefix/bin/hgb"
  if ! mkdir -p -- "$bin_dir" 2>/dev/null || [ ! -w "$bin_dir" ]; then
    warn "cannot write to $bin_dir, so hgb is not linked there"
    return
  fi
  bin_dir=$(cd -- "$bin_dir" && pwd)
  link="$bin_dir/hgb"
  if [ "$link" = "$command_path" ]; then return; fi
  if [ -e "$link" ] && [ ! -L "$link" ]; then
    warn "$link exists and is not a link, so it stays as it is"
    return
  fi
  ln -sfn -- "$prefix/bin/hgb" "$link"
  command_path=$link
  say "Linked $link -> $prefix/bin/hgb"
}

main() {
  version=${HGB_VERSION:-}
  prefix=${HGB_PREFIX:-}
  bin_dir='' archive='' from_source=0
  work='' stage='' old_share=''

  while [ $# -gt 0 ]; do
    case $1 in
      -h|--help) usage; exit 0 ;;
      --from-source) from_source=1; shift ;;
      --version|--prefix|--bin-dir|--archive)
        if [ $# -lt 2 ] || [ -z "$2" ]; then die "$1 needs a value"; fi
        case $1 in
          --version) version=$2 ;;
          --prefix) prefix=$2 ;;
          --bin-dir) bin_dir=$2 ;;
          --archive) archive=$2 ;;
        esac
        shift 2 ;;
      *) usage >&2; die "unknown option $1" ;;
    esac
  done
  if [ -n "$archive" ] && [ "$from_source" = 1 ]; then die "--archive and --from-source exclude each other"; fi

  check_host
  prefix=${prefix:-$HOME/.hgb}
  bin_dir=${bin_dir:-$HOME/.local/bin}
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  work=$(mktemp -d "${TMPDIR:-/tmp}/hgb-install.XXXXXX")

  if [ "$from_source" = 1 ]; then build
  elif [ -n "$archive" ]; then verify_local
  else download
  fi
  install_archive
  link_binary

  installed=$("$prefix/bin/hgb" --version)
  say "Installed $installed in $prefix"
  if ! command -v bun >/dev/null 2>&1; then
    warn "bun is not on PATH. hgb needs it to bundle .ts and .tsx projects: https://bun.sh"
  fi
  case ":$PATH:" in
    *":$(dirname -- "$command_path"):"*) command_path=hgb ;;
    *) warn "$(dirname -- "$command_path") is not on PATH; add it to your shell profile to run plain \"hgb\"" ;;
  esac

  say ""
  say "Getting started:"
  say "  $command_path guide                                     quickstart and documentation"
  say "  $command_path list path/to/src/index.ts                 compositions of a project"
  say "  $command_path render path/to/src/index.ts MyVideo -o out.mp4"
}

# Last, so that a download cut short runs nothing.
main "$@"
