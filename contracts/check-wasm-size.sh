#!/bin/sh
# Build every workspace contract for release and fail if any wasm exceeds the
# network's 131072-byte contract code limit (testnet and mainnet).
set -eu
cd "$(dirname "$0")"
limit=131072
target=${CARGO_TARGET_DIR:-target}
cargo build --release --target wasm32v1-none --workspace --target-dir "$target"
status=0
for name in challenge guard mocks prediction_market perp_lite option_lite playground desk desk_feed collateral_price mirror; do
  wasm="$target/wasm32v1-none/release/$name.wasm"
  if [ ! -f "$wasm" ] || ! size=$(wc -c < "$wasm"); then
    echo "FAIL $wasm: missing or unreadable" >&2
    status=1
    continue
  fi
  size=$(printf '%s' "$size" | tr -d ' ')
  if [ "$size" -gt 0 ] && [ "$size" -le "$limit" ]; then
    echo "ok   $wasm: $size bytes"
  else
    echo "FAIL $wasm: expected 1..$limit bytes, got '$size'" >&2
    status=1
  fi
done
exit "$status"
