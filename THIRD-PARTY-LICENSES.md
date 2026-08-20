# Third-party licenses

NETRA itself is MIT (see [LICENSE](LICENSE)). It has **no runtime package
dependencies** — no `pip install`, no `npm install`, no `node_modules`. The
Python server uses only the standard library, and the frontend is vanilla ES
modules.

What it does carry is a set of **vendored binaries committed to this
repository**, plus components you install separately if you want the local
model. Those are listed here.

---

## Vendored in this repository

Committed under `web/vendor/` so that a fresh clone works with no network.

### tesseract.js — Apache License 2.0

- Version 5.1.1, files `web/vendor/tesseract/tesseract.min.js`, `worker.min.js`
- <https://github.com/naptha/tesseract.js>
- License: Apache-2.0 — <https://github.com/naptha/tesseract.js/blob/master/LICENSE>

The minified bundles embed several MIT/BSD-licensed libraries. Their notices
are preserved verbatim in the repository at
`web/vendor/tesseract/tesseract.min.js.LICENSE.txt` and
`worker.min.js.LICENSE.txt`, and are reproduced here:

- **regenerator-runtime** — MIT, Copyright (c) 2014-present, Facebook, Inc.
  <https://github.com/facebook/regenerator/blob/main/LICENSE>
- **buffer** (the node.js buffer module for the browser) — MIT,
  Feross Aboukhadijeh, <https://github.com/feross/buffer>
- **ieee754** — BSD-3-Clause, Feross Aboukhadijeh,
  <https://github.com/feross/ieee754>
- **zlib.js** — MIT, Copyright (c) 2012 imaya,
  <https://github.com/imaya/zlib.js>

### tesseract.js-core — Apache License 2.0

- Version 5.1.1, files `web/vendor/tesseract-core/tesseract-core-*-lstm.wasm{,.js}`
- <https://github.com/naptha/tesseract.js-core>
- Full license text: `web/vendor/tesseract-core/LICENSE`

This is the Tesseract OCR engine compiled to WebAssembly. The underlying
engine is:

- **Tesseract OCR** — Apache-2.0, Copyright Google Inc. and contributors,
  <https://github.com/tesseract-ocr/tesseract>

### English traineddata — Apache License 2.0

- File `web/vendor/tessdata/eng.traineddata.gz` (4.0.0 "fast" variant)
- <https://github.com/tesseract-ocr/tessdata_fast>
- License: Apache-2.0

Redistributed unmodified. Retrieved via `scripts/fetch-assets.sh`, which
records the exact upstream URL.

---

## Installed separately (not in this repository)

These are optional. NETRA runs without them, using its rule engine instead.

### llama.cpp — MIT License

- <https://github.com/ggml-org/llama.cpp>
- License: MIT, Copyright (c) 2023-2024 The ggml authors
- Cloned and built by `scripts/install-termux.sh`. Not redistributed here.

### Model weights

NETRA does not redistribute any model weights. `scripts/install-termux.sh`
downloads them from Hugging Face at install time. **Model licenses are not the
same as NETRA's license — check the one you use.**

- **Qwen3-1.7B** (default) — Apache-2.0.
  Weights from <https://huggingface.co/unsloth/Qwen3-1.7B-GGUF>, quantised
  from <https://huggingface.co/Qwen/Qwen3-1.7B>.
- **Gemma 3 1B** (fallback for constrained devices) — **Gemma Terms of Use**,
  which is *not* an OSI-approved open source license and carries use
  restrictions. <https://ai.google.dev/gemma/terms>
- **Qwen3-0.6B** (fallback) — Apache-2.0.

Any OpenAI-compatible server on loopback works, including
[ollama](https://github.com/ollama/ollama) (MIT). NETRA neither bundles nor
requires it.

### Python

The server requires only the CPython standard library, under the
**Python Software Foundation License**. PyYAML is used if it happens to be
installed (MIT), but `server/yamlmini.py` covers the profile format without
it, so it is never required.

---

## Fonts and assets

No web fonts are bundled or fetched; the interface uses system font stacks.
The icons in `web/icons/` are original SVG created for this project and are
covered by NETRA's MIT license.

---

## Verifying this list

```bash
grep -rhoE "^(import|from) [a-z_]+" server/ netra.py | sort -u   # stdlib only
cat package.json                                                  # no dependencies
ls web/vendor/                                                    # what is committed
```

If you add a dependency, add it here in the same commit.
