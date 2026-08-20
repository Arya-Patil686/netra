#!/usr/bin/env bash
#
# Re-fetch the vendored OCR assets.
#
# These are committed to the repository on purpose: a fresh clone has to work
# with the radios off, and "run this script first" is a step that fails at a
# venue. This exists to rebuild them after an upgrade, or to repair a bad
# checkout — not as part of normal setup.

set -euo pipefail

VENDOR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/web/vendor"
TESSERACT_VERSION="5.1.1"
CORE_VERSION="5.1.1"
TESSDATA="https://cdn.jsdelivr.net/gh/naptha/tessdata@gh-pages/4.0.0_fast/eng.traineddata.gz"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

echo "==> tesseract.js $TESSERACT_VERSION"
curl -sSL -o "$work/tjs.tgz" \
  "https://registry.npmjs.org/tesseract.js/-/tesseract.js-${TESSERACT_VERSION}.tgz"
mkdir -p "$VENDOR/tesseract"
tar xzf "$work/tjs.tgz" -C "$work"
cp "$work/package/dist/tesseract.min.js" "$work/package/dist/worker.min.js" "$VENDOR/tesseract/"
cp "$work/package/dist/"*.LICENSE.txt "$VENDOR/tesseract/" 2>/dev/null || true

echo "==> tesseract.js-core $CORE_VERSION (LSTM builds, SIMD and scalar)"
curl -sSL -o "$work/core.tgz" \
  "https://registry.npmjs.org/tesseract.js-core/-/tesseract.js-core-${CORE_VERSION}.tgz"
mkdir -p "$VENDOR/tesseract-core"
tar xzf "$work/core.tgz" -C "$work"
# Both the SIMD and the scalar core ship. SIMD is what any current Chrome will
# pick; the scalar build is six megabytes of insurance against the one phone at
# the venue where it is not.
for f in tesseract-core-simd-lstm.wasm.js tesseract-core-simd-lstm.wasm \
         tesseract-core-lstm.wasm.js tesseract-core-lstm.wasm LICENSE; do
  cp "$work/package/$f" "$VENDOR/tesseract-core/"
done

echo "==> English model (4.0.0 fast)"
mkdir -p "$VENDOR/tessdata"
curl -sSL -o "$VENDOR/tessdata/eng.traineddata.gz" "$TESSDATA"

echo
echo "vendored $(du -sh "$VENDOR" | cut -f1) into $VENDOR"
find "$VENDOR" -type f -exec ls -la {} \; | awk '{printf "  %8.1f KB  %s\n", $5/1024, $9}'
echo
echo "verify with: python3 netra.py doctor"
