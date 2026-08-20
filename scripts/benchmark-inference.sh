#!/data/data/com.termux/files/usr/bin/bash
# Measure inference against an already-running llama-server.
# Streams NETRA's real screen-mode prompt and reports TTFT, tok/s, RSS,
# temperature and JSON-schema compliance.
PORT="${NETRA_LLAMA_PORT:-8081}"
N="${1:-3}"
PID=$(pgrep -f llama-server | head -1)

# llama.cpp answers /health with 200 and {"status":"loading model"} while it is
# still loading. Checking only the HTTP code reports ready far too early, which
# is exactly how the first measurement produced empty responses.
echo "waiting for the model to be genuinely ready..."
for i in $(seq 1 300); do
  s=$(curl -s -m 3 "http://127.0.0.1:$PORT/health" | tr -d ' \n')
  case "$s" in *'"status":"ok"'*) echo "ready after ${i}s"; break;; esac
  [ $((i % 15)) -eq 0 ] && echo "  ${i}s: $s"
  sleep 1
done

python3 - "$PORT" "$N" "$PID" <<'PY'
import json, subprocess, sys, time, urllib.request

port, n, pid = sys.argv[1], int(sys.argv[2]), sys.argv[3]
SYS = ("You are NETRA's diagnosis engine. You run offline on a phone. You are given a program "
       "error that was read off a screen with a camera, already parsed. Explain the probable cause "
       "and the fix. Be specific and short. Never invent file paths, versions or API names that are "
       "not in the input. Reply with one JSON object and no other text.")
USER = """PARSED ERROR
language: python
framework: unknown
error class: ModuleNotFoundError
message: No module named 'stripe'
location: /app/services/payment.py:147

OCR RELIABILITY
read from 18 camera frames, mean cross-frame agreement 0.91
low-agreement tokens, treat as possibly misread: 'gateway' (0.45)

RAW TEXT
Traceback (most recent call last):
  File "/app/services/payment.py", line 147, in charge
ModuleNotFoundError: No module named 'stripe'

Reply with this JSON shape:
{"language": "string", "framework": "string or empty", "error_class": "string", "summary": "one sentence", "cause": "two or three sentences", "checks": ["2-4 concrete things to check"], "patch": "a minimal shell command or empty", "confidence": "high | medium | low"}"""

def rss():
    try:
        with open(f"/proc/{pid}/status") as f:
            for line in f:
                if line.startswith("VmRSS"):
                    return int(line.split()[1]) // 1024
    except Exception:
        return None

def temp():
    try:
        out = subprocess.run(["termux-battery-status"], capture_output=True, text=True, timeout=5)
        return json.loads(out.stdout).get("temperature")
    except Exception:
        return None

REQUIRED = ["language", "framework", "error_class", "summary", "cause", "checks", "patch", "confidence"]
results = []
for run in range(1, n + 1):
    body = json.dumps({"model": "netra", "messages": [
        {"role": "system", "content": SYS}, {"role": "user", "content": USER}],
        "temperature": 0.2, "max_tokens": 700, "stream": True}).encode()
    req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", data=body,
                                 headers={"Content-Type": "application/json"})
    t0 = time.monotonic(); ttft = None; toks = 0; parts = []
    try:
        with urllib.request.urlopen(req, timeout=600) as r:
            for raw in r:
                line = raw.decode("utf-8", "replace").strip()
                if not line.startswith("data:"): continue
                d = line[5:].strip()
                if d == "[DONE]": break
                try: chunk = json.loads(d)
                except ValueError: continue
                delta = ((chunk.get("choices") or [{}])[0].get("delta") or {}).get("content") or ""
                if delta:
                    if ttft is None: ttft = time.monotonic() - t0
                    toks += 1; parts.append(delta)
    except Exception as e:
        print(f"run {run}: REQUEST FAILED {e}"); continue
    total = time.monotonic() - t0
    gen = total - (ttft or 0)
    tps = (toks - 1) / gen if gen > 0 and toks > 1 else 0
    text = "".join(parts)
    parsed = None
    start = text.find("{")
    if start >= 0:
        try: parsed = json.loads(text[start:text.rfind("}") + 1])
        except Exception: parsed = None
    missing = [k for k in REQUIRED if not parsed or k not in parsed]
    print(f"run {run}: ttft={ttft:.2f}s total={total:.2f}s tokens={toks} tok/s={tps:.2f} "
          f"rss={rss()}MB temp={temp()}C")
    print(f"        schema={'PARSED' if parsed else 'FAILED'} missing={missing or 'none'}")
    if parsed:
        print(f"        language={parsed.get('language')!r} patch={str(parsed.get('patch'))[:52]!r}")
    else:
        print(f"        RAW: {text[:200]!r}")
    results.append((ttft, tps, bool(parsed), not missing))

if results:
    ok = sum(1 for *_, p, _ in results if p)
    full = sum(1 for *_, f in results if f)
    print(f"\nSUMMARY  parsed {ok}/{len(results)}  complete-schema {full}/{len(results)}")
    print(f"         mean ttft {sum(r[0] or 0 for r in results)/len(results):.2f}s"
          f"  mean tok/s {sum(r[1] for r in results)/len(results):.2f}")
    print(f"         peak rss {rss()}MB  temp {temp()}C")
PY
