#!/data/data/com.termux/files/usr/bin/bash
# Where does time-to-first-token actually go?
# Compares prompt length and Qwen3 thinking mode using llama.cpp's own timings,
# which separate prompt evaluation from generation and cannot be confused by
# how a client counts tokens.
PORT="${NETRA_LLAMA_PORT:-8081}"
python3 - "$PORT" <<'PY'
import json, sys, urllib.request

port = sys.argv[1]
SYS = ("You are NETRA's diagnosis engine. You run offline on a phone. You are given a program "
       "error that was read off a screen with a camera, already parsed. Explain the probable cause "
       "and the fix. Be specific and short. Never invent file paths, versions or API names that are "
       "not in the input. Reply with one JSON object and no other text.")

FULL = """PARSED ERROR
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
    response = gateway.submit(payload, timeout=30)
ModuleNotFoundError: No module named 'stripe'

Reply with this JSON shape:
{"language": "string", "framework": "string or empty", "error_class": "string", "summary": "one sentence", "cause": "two or three sentences", "checks": ["2-4 concrete things to check"], "patch": "a minimal shell command or empty", "confidence": "high | medium | low"}"""

# Everything the model needs and nothing it can derive. The raw trace is
# dropped: the parsed skeleton above it already carries every fact in it, and
# sending both pays for the same information twice on the slowest path.
LEAN = """python ModuleNotFoundError: No module named 'stripe'
at /app/services/payment.py:147
OCR: 18 frames, agreement 0.91, 'gateway' uncertain

JSON only: {"language","framework","error_class","summary","cause","checks":[],"patch","confidence"}"""

def run(label, user, think, sys_prompt=SYS):
    body = {"model": "netra", "messages": [
        {"role": "system", "content": sys_prompt}, {"role": "user", "content": user}],
        "temperature": 0.2, "max_tokens": 700, "stream": False, "cache_prompt": True}
    if think is False:
        body["chat_template_kwargs"] = {"enable_thinking": False}
    req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions",
                                 data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    try:
        d = json.loads(urllib.request.urlopen(req, timeout=900).read())
    except Exception as e:
        print(f"{label:28} FAILED {e}"); return
    t = d.get("timings") or {}
    msg = (d.get("choices") or [{}])[0].get("message", {})
    content = msg.get("content") or ""
    reasoning = msg.get("reasoning_content") or ""
    start = content.find("{")
    parsed = None
    if start >= 0:
        try: parsed = json.loads(content[start:content.rfind("}") + 1])
        except Exception: pass
    need = ["language","framework","error_class","summary","cause","checks","patch","confidence"]
    missing = [k for k in need if not parsed or k not in parsed]
    print(f"{label:28} prompt_n={t.get('prompt_n'):>4}  prompt_ms={t.get('prompt_ms',0):>8.0f}  "
          f"gen_n={t.get('predicted_n'):>4}  gen_ms={t.get('predicted_ms',0):>8.0f}  "
          f"tok/s={t.get('predicted_per_second',0):>6.2f}")
    print(f"{'':28} think_chars={len(reasoning):>5}  schema={'OK' if parsed else 'FAIL'}  "
          f"missing={missing or 'none'}  patch={str(parsed.get('patch') if parsed else '')[:34]!r}")
    total = (t.get('prompt_ms',0) + t.get('predicted_ms',0)) / 1000
    print(f"{'':28} WALL {total:.1f}s")
    print()

print("=== A: current prompt, thinking default ===")
run("A full/think-default", FULL, None)
print("=== B: current prompt, thinking disabled ===")
run("B full/no-think", FULL, False)
print("=== C: lean prompt, thinking disabled ===")
run("C lean/no-think", LEAN, False)
print("=== D: lean prompt + short system, thinking disabled ===")
run("D lean/short-sys/no-think", LEAN, False,
    "NETRA diagnosis engine, offline. Explain the cause and fix. Reply with one JSON object only.")
PY
