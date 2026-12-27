#!/bin/sh
set -eu

repo=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
out=${1:-"$repo/dist"}
mkdir -p "$out"
out=$(CDPATH='' cd -- "$out" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trap 'exit 130' HUP INT TERM

version=0.1.0
case "$(uname -s)" in
    Darwin) os=darwin; library=libbloodmoney_runtime.dylib ;;
    Linux) os=linux; library=libbloodmoney_runtime.so ;;
    *) echo 'Release builder supports macOS and Linux' >&2; exit 1 ;;
esac
case "$(uname -m)" in
    arm64|aarch64) arch=arm64 ;;
    x86_64) arch=amd64 ;;
    *) echo 'Release builder supports arm64 and amd64' >&2; exit 1 ;;
esac
name="bloodmoney-v$version-$os-$arch"
archive="$out/$name.tar.gz"
if [ -e "$archive" ] || [ -e "$archive.sha256" ]; then
    echo "Release already exists: $archive" >&2
    exit 1
fi

bundle="$work/$name"
mkdir -p "$bundle/bin" "$bundle/lib" "$bundle/contracts" "$bundle/tools" "$bundle/release"
cd "$repo"
if [ -n "${BLOODMONEY_COMETBFT:-}" ]; then
    cp "$BLOODMONEY_COMETBFT" "$bundle/bin/cometbft"
else
    GOBIN="$bundle/bin" go install github.com/cometbft/cometbft/cmd/cometbft@v0.38.17
fi
if [ "$("$bundle/bin/cometbft" version)" != '0.38.17' ]; then
    echo 'CometBFT 0.38.17 is required' >&2
    exit 1
fi
(cd consensus && go build -mod=readonly -trimpath -o "$bundle/bin/bloodmoney-abci" .)
blood build bloodmoney.checkpoint.main -o "$bundle/bin/bloodmoney-checkpoint"
blood build bloodmoney.replay.main -o "$bundle/bin/bloodmoney-replay"
cargo build --locked --release --manifest-path runtime/Cargo.toml --target-dir "$work/rust"
cp "$work/rust/release/$library" "$bundle/lib/"

(
    cd contracts/escrow
    BLOOD_CPU=-mno-simd128 blood build escrow_guest.settle --dev --emit cdylib \
        --target wasm32-unknown-unknown -o "$bundle/contracts/escrow.wasm"
)
(
    cd contracts/vesting
    BLOOD_CPU=-mno-simd128 blood build vesting_guest.call --dev --emit cdylib \
        --target wasm32-unknown-unknown -o "$bundle/contracts/vesting.wasm"
)

for tool in block-protocol consensus-app devnet-store faucet journal signed wallet; do
    cp "tools/$tool.mjs" "$bundle/tools/"
done
cp release/operator.mjs release/manifest.mjs "$bundle/release/"
cp release/OPERATIONS.md "$bundle/README.md"
cp release/genesis.example.json "$bundle/"
printf '{"name":"BloodMoney","version":"%s","os":"%s","arch":"%s","block_protocol":2,"cometbft":"0.38.17"}\n' \
    "$version" "$os" "$arch" > "$bundle/RELEASE.json"

rust_target=$(rustc -vV | awk '/^host:/ {print $2}')
cargo metadata --locked --manifest-path runtime/Cargo.toml --format-version 1 \
    --filter-platform "$rust_target" > "$work/cargo.json"
node release/notices.mjs "$bundle" "$work/cargo.json"
node release/manifest.mjs write "$bundle"

COPYFILE_DISABLE=1 tar -czf "$work/$name.tar.gz" -C "$work" "$name"
node release/manifest.mjs archive "$work/$name.tar.gz" > "$work/$name.tar.gz.sha256"
mv "$work/$name.tar.gz" "$archive"
mv "$work/$name.tar.gz.sha256" "$archive.sha256"
printf '%s\n' "$archive"
