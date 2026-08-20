#!/data/data/com.termux/files/usr/bin/bash
#
# NETRA — Termux setup, start to finish.
#
# Written to be run on a phone you have never seen before, over a network that
# may not exist, by someone who has been awake for twenty hours. It is
# idempotent: run it twice and the second run skips what the first finished.
#
#   ./scripts/install-termux.sh              full setup
#   ./scripts/install-termux.sh --no-model   skip the model (rule engine only)
#   ./scripts/install-termux.sh --model-only just fetch and build the model
#
# Install Termux from F-Droid or GitHub, never the Play Store build — that one
# is years stale and its package repositories no longer resolve.

set -euo pipefail

NETRA_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODELS_DIR="$HOME/models"
LLAMA_DIR="$HOME/llama.cpp"

# A 1.7B at Q4_K_M: about 1.1 GB on disk, comfortably inside the RAM budget
# once Chrome is also holding a camera stream and a WASM OCR engine.
# The official Qwen/Qwen3-1.7B-GGUF repo publishes Q8_0 only — a Q4_K_M URL
# against it 404s. unsloth mirrors the same weights at the quantisation the
# plan specifies. Verified 200 before use.
MODEL_URL="https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q4_K_M.gguf"
MODEL_FILE="$MODELS_DIR/Qwen3-1.7B-Q4_K_M.gguf"

SKIP_MODEL=0
MODEL_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --no-model) SKIP_MODEL=1 ;;
    --model-only) MODEL_ONLY=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

say()  { printf "\n\033[1;32m==>\033[0m %s\n" "$*"; }
warn() { printf "\033[1;33m  !\033[0m %s\n" "$*"; }
die()  { printf "\n\033[1;31mfailed:\033[0m %s\n" "$*" >&2; exit 1; }

command -v pkg >/dev/null 2>&1 || die "this script is for Termux (no pkg found)"

if [ "$MODEL_ONLY" -eq 0 ]; then
  say "Storage permission"
  # Needed to reach a USB-C drive or the Downloads folder for pre-staged
  # weights. Harmless if already granted.
  termux-setup-storage 2>/dev/null || warn "could not request storage; continuing"

  say "Package mirror"
  # Termux picks a mirror on first use and can land on a slow one — measured at
  # 61.8 kB/s on a Redmi 13C, which by itself was most of a 210 s toolchain
  # install. That is most of the setup time on a slow link, so
  # pick the mirror deliberately rather than letting it be chosen.
  if [ -t 0 ] && command -v termux-change-repo >/dev/null 2>&1; then
    echo "  If the install below crawls, run 'termux-change-repo' and pick a"
    echo "  geographically close mirror, then re-run this script."
  fi

  say "Base packages"
  pkg update -y >/dev/null 2>&1 || warn "pkg update failed; using what is installed"
  # termux-api here is the CLI package. It is NOT the same thing as the
  # Termux:API app from F-Droid, and both are required: without the app the
  # commands hang, without the package they do not exist. Observed on a phone
  # where the app was installed and termux-wake-lock still was not found.
  pkg install -y python git cmake clang binutils termux-api >/dev/null

  say "Preventing Android from killing the server"
  # Android 12+ terminates long-running child processes of a terminal app. Left
  # alone this kills llama-server mid-inference, and it looks exactly like a
  # crash in your own code — which is an hour you do not have at hour 26.
  if command -v termux-wake-lock >/dev/null 2>&1; then
    termux-wake-lock && echo "  wakelock acquired"
  fi
  cat <<'NOTE'

  One manual step, once per device, from a computer with adb:

      adb shell "/system/bin/device_config set_sync_disabled_for_tests persistent"
      adb shell "/system/bin/device_config put activity_manager \
          max_phantom_processes 2147483647"

  Without it Android's phantom process killer will terminate llama-server
  during a long generation. Everything else here works regardless.

NOTE
fi

if [ "$SKIP_MODEL" -eq 0 ]; then
  say "Building llama.cpp"
  if [ -x "$LLAMA_DIR/build/bin/llama-server" ]; then
    echo "  already built at $LLAMA_DIR/build/bin/llama-server"
  else
    [ -d "$LLAMA_DIR" ] || git clone --depth 1 https://github.com/ggml-org/llama.cpp "$LLAMA_DIR"
    cd "$LLAMA_DIR"
    # CPU only, deliberately. On Android, llama.cpp does not use the Hexagon
    # NPU, and a QNN or Vulkan backend is a large detour for uncertain gain.
    cmake -B build -DGGML_NATIVE=ON -DLLAMA_CURL=OFF >/dev/null
    # Cap parallelism at four. Measured on a Redmi 13C 5G: eight concurrent
    # clang jobs against ~3 GB of available RAM gets the build OOM-killed, and
    # it presents as a truncated log rather than as any recognisable error.
    JOBS=$(nproc); [ "$JOBS" -gt 4 ] && JOBS=4
    echo "  building with $JOBS of $(nproc) cores (memory-bound, not CPU-bound)"
    cmake --build build --config Release -j"$JOBS" --target llama-server >/dev/null
    echo "  built llama-server"
  fi

  say "Model weights"
  mkdir -p "$MODELS_DIR"
  if [ -f "$MODEL_FILE" ]; then
    echo "  already present: $MODEL_FILE"
  elif [ -f "$HOME/storage/downloads/$(basename "$MODEL_FILE")" ]; then
    # Pre-staged on a USB-C drive: the path that works with no network at all.
    cp "$HOME/storage/downloads/$(basename "$MODEL_FILE")" "$MODEL_FILE"
    echo "  copied from Downloads"
  else
    echo "  downloading (~1.1 GB) — this is the only step that needs a network"
    curl -L --fail --progress-bar -o "$MODEL_FILE.part" "$MODEL_URL"
    mv "$MODEL_FILE.part" "$MODEL_FILE"
  fi
fi

say "Checking NETRA"
cd "$NETRA_DIR"
python3 netra.py doctor || warn "doctor reported problems — read them before use"

cat <<EOF

  Setup complete.

  Two terminals (swipe from the left edge in Termux for a new session):

    1)  $LLAMA_DIR/build/bin/llama-server \\
            -m $MODEL_FILE \\
            --host 127.0.0.1 --port 8081 -c 4096 -t 4 --no-warmup

    2)  cd $NETRA_DIR && python3 netra.py serve

  Then open Chrome at http://127.0.0.1:8080

  Turn on airplane mode first. Nothing will change, which is the point.

EOF
