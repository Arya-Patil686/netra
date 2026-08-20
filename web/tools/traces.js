/**
 * The stack traces the OCR corpus is filmed against.
 *
 * Kept as data so the ground truth used to score a capture is the exact string
 * that was on screen when it was filmed — not a retyped approximation, which
 * would put transcription errors into the measurement of a tool whose whole
 * purpose is eliminating transcription errors.
 *
 * Chosen for the properties that break OCR rather than for variety: glyphs
 * that confuse (0/O, 1/l/I, 5/S), long unbroken paths, punctuation-dense
 * lines, and mixed case.
 */

export const TRACES = [
  {
    id: "python-connection",
    language: "python",
    text: `Traceback (most recent call last):
  File "/app/services/payment.py", line 147, in charge
    response = gateway.submit(payload, timeout=30)
  File "/usr/lib/python3.11/site-packages/urllib3/connection.py", line 616, in _make_request
    self.endheaders()
ConnectionRefusedError: [Errno 111] Connection refused`,
  },
  {
    id: "python-import",
    language: "python",
    text: `Traceback (most recent call last):
  File "/opt/build/src/ingest.py", line 12, in <module>
    import boto3
ModuleNotFoundError: No module named 'boto3'`,
  },
  {
    id: "node-typeerror",
    language: "javascript",
    text: `TypeError: Cannot read properties of undefined (reading 'map')
    at ProductList (/app/src/components/ProductList.jsx:24:18)
    at renderWithHooks (/app/node_modules/react-dom/cjs/react-dom.development.js:14985:18)
    at mountIndeterminateComponent (/app/node_modules/react-dom/cjs/react-dom.development.js:17811:13)`,
  },
  {
    id: "java-npe",
    language: "java",
    text: `FATAL EXCEPTION: main
Process: com.example.app, PID: 8123
java.lang.NullPointerException: Attempt to invoke virtual method
    'int android.view.View.getId()' on a null object reference
\tat com.example.app.MainActivity.onCreate(MainActivity.java:42)
\tat android.app.Activity.performCreate(Activity.java:8305)`,
  },
  {
    id: "go-panic",
    language: "go",
    text: `panic: runtime error: index out of range [3] with length 3

goroutine 1 [running]:
main.processBatch(0x14000112000, 0x3)
\t/src/worker/batch.go:88 +0x1f4
main.main()
\t/src/worker/main.go:31 +0x68`,
  },
  {
    id: "glyph-torture",
    language: "shell",
    text: `ERR_0S1I5S: lI0O checksum 5S0O mismatch
expected B8B8-0O0O-1Il1-5S5S got 8B8B-O0O0-l1lI-S5S5
at /var/l0g/sys1em/8ackup-2026-08-20T15:41:09Z.l0g line 1057`,
  },
];
