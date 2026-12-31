#!/usr/bin/env bash
# Packs hgb and the files it needs at run time into a release archive for Apple Silicon Macs.
set -euo pipefail

usage() {
  cat <<'EOF'
usage: scripts/package-release.sh [--version TAG] [--bin PATH] [--out-dir DIR]

  --version TAG  release version, with or without the leading v (default: package.blood's)
  --bin PATH     binary to pack (default: builds out/hgb with blood)
  --out-dir DIR  where the archive and its checksums go (default: out/dist)

Writes hgb-vX.Y.Z-darwin-arm64.tar.gz, the same name with .sha256, and SHA256SUMS.txt.
EOF
}

die() { printf 'package-release: %s\n' "$*" >&2; exit 1; }

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
version='' bin='' out_dir="$root/out/dist"

while [ $# -gt 0 ]; do
  case $1 in
    -h|--help) usage; exit 0 ;;
    --version|--bin|--out-dir)
      [ $# -ge 2 ] && [ -n "$2" ] || die "$1 needs a value"
      case $1 in
        --version) version=$2 ;;
        --bin) bin=$2 ;;
        --out-dir) out_dir=$2 ;;
      esac
      shift 2 ;;
    *) usage >&2; die "unknown option $1" ;;
  esac
done

if [ -z "$version" ]; then
  version=$(sed -n 's/^ *version: "\([^"]*\)".*/\1/p' "$root/package.blood")
fi
version=${version#v}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]+)?$ ]] || die "not a version: \"$version\""

if [ -z "$bin" ]; then
  blood=$(command -v blood || true)
  [ -n "$blood" ] || blood="$HOME/.blood/bin/blood"
  [ -x "$blood" ] || die "blood is not installed (https://blood-lang.org); or pass --bin PATH"
  bin="$root/out/hgb"
  mkdir -p "$root/out"
  (cd "$root" && "$blood" build hgb.main --release --opt 3 --lto thin -o out/hgb)
fi
[ -f "$bin" ] && [ -x "$bin" ] || die "no executable at $bin"
[ "$(lipo -archs "$bin" 2>/dev/null)" = arm64 ] || die "$bin is not an arm64 macOS binary"
bin=$(cd -- "$(dirname -- "$bin")" && pwd)/$(basename -- "$bin")
reported=$("$bin" --version)
[ "$reported" = "hgb $version" ] || die "$bin is \"$reported\", not \"hgb $version\""

name="hgb-v$version-darwin-arm64"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/hgb-package.XXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
top="$tmp/$name"
share="$top/share/hgb"
mkdir -p "$top/bin" "$share/js/mc" "$share/fonts" "$share/assets/fonts" "$share/licenses"

cp "$bin" "$top/bin/hgb"
# Named by kind, so that js/fixtures/ and stray files stay out.
cp "$root"/js/*.ts "$root"/js/*.mjs "$share/js/"
cp "$root"/js/mc/*.ts "$root"/js/mc/*.mjs "$share/js/mc/"
for file in Inter_400Regular.ttf Inter_600SemiBold.ttf Inter_800ExtraBold.ttf OFL.txt; do
  cp "$root/examples/public/fonts/$file" "$share/fonts/"
done
cp "$root/assets/fonts/InterVariable.ttf" "$root/assets/fonts/InterVariable-OFL.txt" "$share/assets/fonts/"
# QuickJS-NG is linked into the binary, and its license has to come along.
cp "$root/vendor/quickjs/LICENSE" "$share/licenses/quickjs-ng.txt"
cp "$root/LICENSE" "$root/README.md" "$top/"

find "$top" -type d -exec chmod 755 {} +
find "$top" -type f -exec chmod 644 {} +
chmod 755 "$top/bin/hgb"

mkdir -p "$out_dir"
out_dir=$(cd -- "$out_dir" && pwd)
archive="$name.tar.gz"
# macOS's own tar, without extended attributes or the name of whoever builds.
COPYFILE_DISABLE=1 /usr/bin/tar --no-mac-metadata --no-xattrs --uid 0 --gid 0 --uname root --gname wheel \
  -C "$tmp" -czf "$tmp/$archive" "$name"
mv -f "$tmp/$archive" "$out_dir/$archive"
cd "$out_dir"
shasum -a 256 "$archive" > "$archive.sha256"
cp "$archive.sha256" SHA256SUMS.txt

printf '%s\n' "$out_dir/$archive ($(du -h "$archive" | cut -f1 | tr -d ' '))"
cat SHA256SUMS.txt
