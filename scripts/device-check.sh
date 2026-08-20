#!/data/data/com.termux/files/usr/bin/bash
#
# NETRA device check — can this phone run the whole stack?
#
# Self-contained: no NETRA checkout required, no network beyond the model
# download. It reports the environment, clones and builds llama.cpp, fetches a
# model, starts llama-server, and puts NETRA's real screen-mode prompt through
# it — so the JSON-schema result is the real one, not a proxy.
#
# Every timing is printed with the device it came from. A performance number
# without its hardware attached is worse than no number.
#
#   ./device-check.sh              full run
#   ./device-check.sh --quick      skip the build if llama-server exists
#   ./device-check.sh --env-only   environment only, no build or download

set -uo pipefail

MODELS="$HOME/models"
LLAMA="$HOME/llama.cpp"
PORT="${NETRA_LLAMA_PORT:-8081}"
MODEL_NAME="Qwen3-1.7B-Q4_K_M.gguf"
# The official Qwen/Qwen3-1.7B-GGUF repo publishes Q8_0 only — a Q4_K_M URL
# against it 404s. unsloth mirrors the same weights at the quantisation the
# plan specifies. Verified 200 before use.
MODEL_URL="https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/main/${MODEL_NAME}"
# Fallbacks for a phone that cannot hold a 1.7B alongside Chrome.
SMALL_NAME="gemma-3-1b-it-Q4_K_M.gguf"
SMALL_URL="https://huggingface.co/ggml-org/gemma-3-1b-it-GGUF/resolve/main/${SMALL_NAME}"

QUICK=0; ENV_ONLY=0
for a in "$@"; do
  case "$a" in
    --quick) QUICK=1 ;;
    --env-only) ENV_ONLY=1 ;;
  esac
done

TMP="${TMPDIR:-$PREFIX/tmp}"; mkdir -p "$TMP" 2>/dev/null
t0=$(date +%s)
say() { printf "\n### %s\n" "$*"; }
kv()  { printf "%-26s %s\n" "$1" "$2"; }
elapsed() { echo $(( $(date +%s) - t0 ))s; }

echo "=================== NETRA DEVICE CHECK ==================="
date

say "ENVIRONMENT"
kv "termux_version" "${TERMUX_VERSION:-unknown}"
kv "prefix" "${PREFIX:-unset}"
kv "arch" "$(uname -m)"
kv "kernel" "$(uname -r)"
kv "android_release" "$(getprop ro.build.version.release 2>/dev/null)"
kv "android_sdk" "$(getprop ro.build.version.sdk 2>/dev/null)"
kv "device" "$(getprop ro.product.manufacturer 2>/dev/null) $(getprop ro.product.model 2>/dev/null)"
kv "soc" "$(getprop ro.board.platform 2>/dev/null)"
kv "os_flavour" "$(getprop ro.mi.os.version.name 2>/dev/null || echo stock)"
kv "cores" "$(nproc 2>/dev/null)"
kv "max_freqs_khz" "$(cat /sys/devices/system/cpu/cpu*/cpufreq/cpuinfo_max_freq 2>/dev/null | sort -u | tr '\n' ' ')"
kv "mem_total_mb" "$(( $(grep MemTotal /proc/meminfo | awk '{print $2}') / 1024 ))"
kv "mem_avail_mb" "$(( $(grep MemAvailable /proc/meminfo | awk '{print $2}') / 1024 ))"
kv "storage_free" "$(df -h "$HOME" 2>/dev/null | tail -1 | awk '{print $4}')"
kv "python" "$(python3 -V 2>&1 || echo ABSENT)"
kv "pyyaml" "$(python3 -c 'import yaml' 2>/dev/null && echo present || echo 'absent (yamlmini covers it)')"
kv "sqlite3_module" "$(python3 -c 'import sqlite3' 2>/dev/null && echo present || echo ABSENT)"

say "PROCESS SURVIVAL"
kv "termux-wake-lock" "$(command -v termux-wake-lock >/dev/null && echo available || echo 'ABSENT (pkg install termux-api)')"
if command -v termux-wake-lock >/dev/null; then termux-wake-lock 2>/dev/null && kv "wakelock" "acquired"; fi
kv "phantom_max" "$(/system/bin/device_config get activity_manager max_phantom_processes 2>/dev/null || echo 'unreadable from app uid')"
kv "battery" "$(command -v termux-battery-status >/dev/null && termux-battery-status 2>/dev/null | tr -d '\n ' || echo 'termux-api absent')"

say "THERMAL (baseline, before load)"
zones=0
for z in /sys/class/thermal/thermal_zone*/; do
  t=$(cat "$z/temp" 2>/dev/null); n=$(cat "$z/type" 2>/dev/null)
  [ -n "$t" ] && [ "$t" -gt 1000 ] 2>/dev/null && { echo "  $(basename "$z") $n = $(( t / 1000 ))C"; zones=$((zones+1)); }
done
# Many Android builds block sysfs thermal to app UIDs. The battery sensor is
# reachable through termux-api and is the fallback source of truth.
[ "$zones" = "0" ] && kv "sysfs_thermal" "unreadable from app uid — using battery sensor"
batt_temp() { termux-battery-status 2>/dev/null | sed -n 's/.*"temperature":[ ]*\([0-9.]*\).*/\1/p'; }
kv "battery_temp_c" "$(batt_temp)"
[ "$ENV_ONLY" = "1" ] && { echo; echo "env-only, stopping. total $(elapsed)"; exit 0; }

say "TOOLCHAIN"
need="git cmake clang python curl"
missing=""
for c in $need; do command -v "$c" >/dev/null || missing="$missing $c"; done
if [ -n "$missing" ]; then
  echo "installing:$missing"
  tinstall=$(date +%s)
  pkg install -y git cmake clang binutils python curl >/dev/null 2>&1
  kv "pkg_install_time" "$(( $(date +%s) - tinstall ))s"
fi
for c in $need; do kv "$c" "$(command -v "$c" >/dev/null && ($c --version 2>&1 | head -1) || echo MISSING)"; done
kv "python3_after_install" "$(python3 -V 2>&1 || echo STILL-ABSENT)"
kv "sqlite3_after_install" "$(python3 -c 'import sqlite3;print("present")' 2>/dev/null || echo ABSENT)"

say "LLAMA.CPP BUILD"
if [ -x "$LLAMA/build/bin/llama-server" ]; then
  kv "build" "skipped — binary already present (delete ~/llama.cpp/build to force)"
else
  tb=$(date +%s)
  if [ ! -d "$LLAMA/.git" ]; then
    git clone --depth 1 https://github.com/ggml-org/llama.cpp "$LLAMA" >/dev/null 2>&1 \
      || { echo "CLONE FAILED — no network?"; exit 1; }
  fi
  cd "$LLAMA" || exit 1
  kv "llama_commit" "$(git rev-parse --short HEAD 2>/dev/null)"
  # CPU only. On Android llama.cpp does not use the Hexagon NPU, and chasing a
  # QNN or Vulkan backend is a large detour for uncertain gain.
  if cmake -B build -DGGML_NATIVE=ON -DLLAMA_CURL=OFF -DBUILD_SHARED_LIBS=OFF >"$TMP/cm.log" 2>&1; then
    kv "cmake_configure" "ok"
  else
    echo "CMAKE CONFIGURE FAILED:"; tail -20 "$TMP/cm.log"; exit 1
  fi
  # Cap parallelism. Eight concurrent clang jobs against ~3 GB of available
  # RAM gets the build OOM-killed, which presents as a truncated log rather
  # than as an error anyone would recognise.
  JOBS=$(nproc); [ "$JOBS" -gt 4 ] && JOBS=4
  kv "build_jobs" "$JOBS of $(nproc) cores"
  if cmake --build build --config Release -j"$JOBS" --target llama-server >"$TMP/build.log" 2>&1; then
    kv "build_result" "OK"
  else
    echo "BUILD FAILED:"; tail -30 "$TMP/build.log"; exit 1
  fi
  kv "build_time" "$(( $(date +%s) - tb ))s"
fi
kv "llama_server_bin" "$(ls -la "$LLAMA/build/bin/llama-server" 2>/dev/null | awk '{print $5" bytes"}')"

say "MODEL"
mkdir -p "$MODELS"
AVAIL=$(( $(grep MemAvailable /proc/meminfo | awk '{print $2}') / 1024 ))
if [ "$AVAIL" -lt 2200 ]; then
  echo "  only ${AVAIL}MB available — using the 1B instead of the 1.7B"
  MODEL_NAME="$SMALL_NAME"; MODEL_URL="$SMALL_URL"
fi
MODEL="$MODELS/$MODEL_NAME"
if [ -f "$MODEL" ]; then
  kv "model" "already present"
else
  td=$(date +%s)
  curl -L --fail --silent --show-error -o "$MODEL.part" "$MODEL_URL" && mv "$MODEL.part" "$MODEL" \
    || { echo "MODEL DOWNLOAD FAILED"; exit 1; }
  kv "download_time" "$(( $(date +%s) - td ))s"
fi
kv "model_file" "$MODEL_NAME"
kv "model_size_mb" "$(( $(stat -c %s "$MODEL" 2>/dev/null || echo 0) / 1048576 ))"

say "LLAMA-SERVER"
pkill -f llama-server 2>/dev/null; sleep 1
tl=$(date +%s)
THREADS=$(nproc); [ "$THREADS" -gt 6 ] && THREADS=6
"$LLAMA/build/bin/llama-server" -m "$MODEL" --host 127.0.0.1 --port "$PORT" \
  -c 4096 -t "$THREADS" --no-warmup > "$HOME/llama-server.log" 2>&1 &
LPID=$!
kv "pid" "$LPID"
up=0
for i in $(seq 1 120); do
  if curl -s -m 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then up=1; break; fi
  kill -0 $LPID 2>/dev/null || { echo "SERVER DIED DURING LOAD:"; tail -20 "$HOME/llama-server.log"; exit 1; }
  sleep 1
done
[ "$up" = "1" ] || { echo "SERVER NEVER became healthy"; tail -20 "$HOME/llama-server.log"; exit 1; }
kv "model_load_time" "$(( $(date +%s) - tl ))s"
kv "rss_after_load_mb" "$(( $(grep VmRSS /proc/$LPID/status 2>/dev/null | awk '{print $2}') / 1024 ))"

say "REAL DIAGNOSE PATH (NETRA's actual screen-mode prompt)"
REQ=$(cat <<'JSON'
{"messages":[
{"role":"system","content":"You are NETRA's diagnosis engine. You run offline on a phone. You are given a program error that was read off a screen with a camera, already parsed. Explain the probable cause and the fix. Be specific and short. Never invent file paths, versions or API names that are not in the input. Reply with one JSON object and no other text."},
{"role":"user","content":"PARSED ERROR\nlanguage: python\nframework: unknown\nerror class: ModuleNotFoundError\nmessage: No module named 'stripe'\nlocation: /app/services/payment.py:147\n\nOCR RELIABILITY\nread from 18 camera frames, mean cross-frame agreement 0.91\nlow-agreement tokens, treat as possibly misread: 'gateway' (0.45)\n\nRAW TEXT\nTraceback (most recent call last):\n  File \"/app/services/payment.py\", line 147, in charge\nModuleNotFoundError: No module named 'stripe'\n\nReply with this JSON shape:\n{\"language\": \"string\", \"framework\": \"string or empty\", \"error_class\": \"string\", \"summary\": \"one sentence\", \"cause\": \"two or three sentences\", \"checks\": [\"2-4 concrete things to check\"], \"patch\": \"a minimal shell command or empty\", \"confidence\": \"high | medium | low\"}"}],
"temperature":0.2,"max_tokens":700,"stream":false,"model":"netra"}
JSON
)
tg=$(date +%s%3N 2>/dev/null || echo 0)
RESP=$(curl -s -m 300 -X POST "http://127.0.0.1:$PORT/v1/chat/completions" \
        -H 'Content-Type: application/json' -d "$REQ")
tg2=$(date +%s%3N 2>/dev/null || echo 0)
echo "$RESP" > "$HOME/netra-probe-response.json"
kv "wall_time_ms" "$(( tg2 - tg ))"
python3 - "$HOME/netra-probe-response.json" <<'PY'
import json,sys,re
raw=open(sys.argv[1]).read()
try: d=json.loads(raw)
except Exception as e: print("  RESPONSE NOT JSON:", raw[:300]); sys.exit()
u=d.get("usage") or {}
print(f"  prompt_tokens            {u.get('prompt_tokens')}")
print(f"  completion_tokens        {u.get('completion_tokens')}")
t=d.get("timings") or {}
if t:
    print(f"  prompt_eval_per_sec      {t.get('prompt_per_second')}")
    print(f"  predicted_per_sec        {t.get('predicted_per_second')}")
    print(f"  prompt_ms (TTFT proxy)   {t.get('prompt_ms')}")
content=(d.get("choices") or [{}])[0].get("message",{}).get("content","")
m=re.search(r"\{.*\}", content, re.S)
ok=False
if m:
    try:
        parsed=json.loads(m.group(0)); ok=True
        need=["language","error_class","summary","cause","checks","patch","confidence"]
        missing=[k for k in need if k not in parsed]
        print(f"  SCHEMA parsed            YES")
        print(f"  SCHEMA missing_keys      {missing or 'none'}")
        print(f"  language                 {parsed.get('language')!r}")
        print(f"  patch                    {str(parsed.get('patch'))[:60]!r}")
    except Exception as e: print("  SCHEMA parsed            NO -", e)
if not ok: print("  RAW HEAD:", content[:250].replace("\n"," "))
PY

say "SUSTAINED LOAD (3 x same request, watch for throttle)"
for i in 1 2 3; do
  s=$(date +%s%3N 2>/dev/null || echo 0)
  curl -s -m 300 -X POST "http://127.0.0.1:$PORT/v1/chat/completions" \
    -H 'Content-Type: application/json' -d "$REQ" \
    | python3 -c "import sys,json; d=json.load(sys.stdin); t=d.get('timings') or {}; print(f\"  run $i  tok/s={t.get('predicted_per_second')}  prompt_ms={t.get('prompt_ms')}\")" 2>/dev/null
  hot=$(cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null | sort -rn | head -1)
  if [ -n "$hot" ]; then hotc="$(( hot / 1000 ))C"; else hotc="$(batt_temp)C (battery)"; fi
  echo "         temp=$hotc  rss=$(( $(grep VmRSS /proc/$LPID/status 2>/dev/null | awk '{print $2}') / 1024 ))MB  avail=$(( $(grep MemAvailable /proc/meminfo | awk '{print $2}') / 1024 ))MB"
done

say "SURVIVAL CHECK"
sleep 20
if kill -0 $LPID 2>/dev/null; then kv "server_alive_after_20s" "YES"; else
  kv "server_alive_after_20s" "NO — killed by the OS (see README: process survival)"; tail -5 "$HOME/llama-server.log"; fi

echo
echo "=================== DONE in $(elapsed) ==================="
echo "llama-server still running on 127.0.0.1:$PORT (pid $LPID)"
echo "stop it with: pkill -f llama-server"
