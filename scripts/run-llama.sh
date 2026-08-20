#!/usr/bin/env bash
#
# Start llama-server with the settings NETRA's prompts are tuned for.
#
# The context is small on purpose. Both prompts are short and structured — a
# parsed trace or a pattern descriptor, never a wall of text — so 4096 tokens
# is ample, and every token of context you do not allocate is RAM the camera
# stream and the OCR engine get to keep.

set -euo pipefail

MODEL="${NETRA_MODEL:-$HOME/models/Qwen3-1.7B-Q4_K_M.gguf}"
PORT="${NETRA_LLAMA_PORT:-8081}"
BIN="${NETRA_LLAMA_BIN:-$HOME/llama.cpp/build/bin/llama-server}"
THREADS="${NETRA_THREADS:-$(nproc 2>/dev/null || echo 4)}"

[ -x "$BIN" ] || { echo "llama-server not found at $BIN" >&2; exit 1; }
[ -f "$MODEL" ] || { echo "model not found at $MODEL" >&2; exit 1; }

echo "starting llama-server on 127.0.0.1:$PORT with $THREADS threads"
echo "model: $(basename "$MODEL")"

# Bound to loopback explicitly. NETRA refuses any non-loopback model endpoint,
# and the server should not be listening anywhere else either.
exec "$BIN" \
  -m "$MODEL" \
  --host 127.0.0.1 \
  --port "$PORT" \
  -c 4096 \
  -t "$THREADS" \
  --no-warmup \
  "$@"
