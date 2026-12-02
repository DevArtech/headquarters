#!/usr/bin/env bash
# Build bcl's release binary into tools/bcl/dist/bcl (where Headquarters looks for it).
#   ./build.sh                       this machine (x86_64-unknown-linux-gnu on the PC)
#   TARGET=aarch64-unknown-linux-gnu ./build.sh   another target (cross-builds are phase 4: needs that target's linker)
# "Static-ish": everything is linked in (rustls with ring, no OpenSSL, webpki roots built in) except glibc itself.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
TARGET="${TARGET:-$(rustc -vV | sed -n 's/^host: //p')}"
rustup target list --installed | grep -qx "$TARGET" || rustup target add "$TARGET"
cargo build --release --locked --target "$TARGET"
mkdir -p dist
cp "target/$TARGET/release/bcl" "dist/bcl-$TARGET.tmp"
mv -f "dist/bcl-$TARGET.tmp" "dist/bcl-$TARGET"
# the host's build is the one HQ runs
if [ "$TARGET" = "$(rustc -vV | sed -n 's/^host: //p')" ]; then ln -sfn "bcl-$TARGET" dist/bcl; fi
ls -l "dist/bcl-$TARGET"
