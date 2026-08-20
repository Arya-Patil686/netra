"""Server-side tests. Standard library only, so they run on the venue phone.

    python3 -m unittest discover -s tests -v
    python3 tests/test_netra.py

The QR encoder's tests deserve a note. It was validated during development by
round-tripping several hundred payloads through OpenCV's decoder and by
comparing its output matrix bit-for-bit against the reference `qrcode`
library across all four error-correction levels and versions 1 to 34. Neither
of those can be a dependency here, so what remains are the checks that catch
a regression without them: the capacity table against the published values,
structural invariants of the matrix, and known-good fixtures.
"""

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from server import fallback, handoff, jsonish, profiles, qr, traces, yamlmini  # noqa: E402
from server.config import Config  # noqa: E402
from server.history import History  # noqa: E402
from server.llm import LlamaClient, NonLoopbackEndpoint, _parameters_from_name, _quantisation_from_name  # noqa: E402
from server.prompts import screen_messages, signal_messages  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


class YamlMiniTests(unittest.TestCase):
    """The fallback parser has to handle everything the profile pack uses."""

    def test_scalars_and_types(self):
        data = yamlmini.load("a: 1\nb: 2.5\nc: true\nd: null\ne: hello\nf: \"quoted: colon\"")
        self.assertEqual(data, {"a": 1, "b": 2.5, "c": True, "d": None,
                                "e": "hello", "f": "quoted: colon"})

    def test_nested_lists_of_mappings(self):
        data = yamlmini.load(
            "patterns:\n"
            "  - state: one\n"
            "    match:\n"
            "      color: red\n"
            "      frequency_hz: [2.5, 3.5]\n"
            "  - state: two\n"
            "    match: {color: green, kind: solid}\n"
        )
        self.assertEqual(len(data["patterns"]), 2)
        self.assertEqual(data["patterns"][0]["match"]["frequency_hz"], [2.5, 3.5])
        self.assertEqual(data["patterns"][1]["match"], {"color": "green", "kind": "solid"})

    def test_block_scalars_preserve_line_structure(self):
        data = yamlmini.load("action: |\n  first line\n  second line\nnext: 1")
        self.assertEqual(data["action"], "first line\nsecond line\n")
        self.assertEqual(data["next"], 1)

    def test_folded_scalars_join_lines(self):
        data = yamlmini.load("notes: >\n  one\n  two\nother: 2")
        self.assertEqual(data["notes"], "one two")

    def test_comments_are_ignored_but_not_inside_quotes(self):
        data = yamlmini.load('a: 1  # trailing\n# whole line\nb: "hash # inside"')
        self.assertEqual(data, {"a": 1, "b": "hash # inside"})

    def test_every_shipped_profile_parses_identically_to_pyyaml_if_present(self):
        try:
            import yaml
        except ImportError:
            self.skipTest("PyYAML not installed; the fallback is the only parser here")
        for path in sorted((ROOT / "profiles").glob("*.yaml")):
            with self.subTest(profile=path.name):
                text = path.read_text(encoding="utf-8")
                self.assertEqual(yamlmini.load(text), yaml.safe_load(text))


class ProfilePackTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pack = profiles.ProfilePack.load(ROOT / "profiles")

    def test_pack_loads_and_validates(self):
        self.assertGreaterEqual(len(self.pack.devices), 4)
        self.assertGreaterEqual(self.pack.pattern_count(), 15)

    def test_every_profile_cites_a_source(self):
        for device in self.pack.devices:
            with self.subTest(device=device["id"]):
                self.assertTrue(device.get("source"), "a profile without a citation is folklore")

    def test_documented_patterns_match_their_own_device(self):
        """Each pattern, fed back as an ideal observation, must find itself."""
        for device in self.pack.devices:
            for pattern in device["patterns"]:
                spec = pattern["match"]
                observed = {}
                for field, value in spec.items():
                    if isinstance(value, list) and field != "groups":
                        observed[field] = (float(value[0]) + float(value[1])) / 2
                    else:
                        observed[field] = value
                with self.subTest(device=device["id"], state=pattern["state"]):
                    top = self.pack.match(observed)[0]
                    self.assertEqual(top.verdict, "match")
                    self.assertEqual((top.device_id, top.state), (device["id"], pattern["state"]))

    def test_colour_contradiction_is_a_veto(self):
        score, _ = profiles.score_pattern(
            {"color": "green", "kind": "repeating", "frequency_hz": 3.0},
            {"color": "red", "kind": "repeating", "frequency_hz": [2.5, 3.5]},
        )
        self.assertEqual(score, 0.0)

    def test_a_disagreeing_rate_sinks_an_otherwise_perfect_match(self):
        """Genetec's two red states differ only in rate; that must be decisive."""
        candidates = self.pack.match(
            {"color": "red", "kind": "repeating", "frequency_hz": 2.9, "duty": 0.3},
        )
        top, runner_up = candidates[0], candidates[1]
        self.assertEqual(top.state, "major-failure")
        self.assertGreater(top.score - runner_up.score, 0.3)

    def test_a_neighbouring_pulse_count_never_reads_as_a_confident_match(self):
        candidates = self.pack.match(
            {"color": "green", "kind": "grouped", "groups": [3], "gap_ms": 1400},
        )
        self.assertEqual(candidates[0].state, "bootloader-not-found")
        four_flashes = next(c for c in candidates if c.state == "bootloader-not-launched")
        self.assertNotEqual(four_flashes.verdict, "match")

    def test_unknown_hardware_produces_no_match(self):
        candidates = self.pack.match(
            {"color": "magenta", "kind": "irregular", "frequency_hz": 1.3, "duty": 0.92},
        )
        self.assertNotEqual(candidates[0].verdict, "match")

    def test_malformed_profiles_are_rejected_with_a_useful_message(self):
        cases = {
            "missing state": "id: x\nname: X\npatterns:\n  - severity: info\n    match: {color: red}\n",
            "unknown field": "id: x\nname: X\npatterns:\n  - state: s\n    match: {colour: red}\n",
            "bad severity": "id: x\nname: X\npatterns:\n  - state: s\n    severity: nope\n    match: {color: red}\n",
            "empty match": "id: x\nname: X\npatterns:\n  - state: s\n    match:\n",
        }
        for label, text in cases.items():
            with self.subTest(case=label):
                with self.assertRaises(profiles.ProfileError):
                    profiles._validate(yamlmini.load(text), "test.yaml")


class TraceAnalysisTests(unittest.TestCase):
    CASES = [
        ("python", "ModuleNotFoundError", """Traceback (most recent call last):
  File "/app/main.py", line 12, in <module>
    import requests
ModuleNotFoundError: No module named 'requests'"""),
        ("javascript", "TypeError", """TypeError: Cannot read properties of undefined (reading 'map')
    at ProductList (/app/src/components/ProductList.jsx:24:18)"""),
        ("java", "java.lang.NullPointerException", """FATAL EXCEPTION: main
Process: com.example.app, PID: 8123
java.lang.NullPointerException: Attempt to invoke a virtual method on a null object reference
\tat com.example.app.MainActivity.onCreate(MainActivity.java:42)"""),
        ("go", "runtime error", "panic: runtime error: index out of range [3] with length 3\n\ngoroutine 1 [running]:"),
        ("rust", "panic", "thread 'main' panicked at src/main.rs:14:9:\ncalled `Option::unwrap()` on a `None` value"),
        ("c/c++", "error", "src/parse.c:88:5: error: implicit declaration of function 'strdup'"),
    ]

    def test_languages_and_error_classes_are_identified(self):
        for language, error_class, text in self.CASES:
            with self.subTest(language=language):
                analysis = traces.analyse(text)
                self.assertEqual(analysis.language, language)
                self.assertIn(error_class.split(".")[-1], analysis.error_class)

    def test_the_innermost_frame_becomes_the_location(self):
        analysis = traces.analyse(self.CASES[0][2])
        self.assertEqual(analysis.location, "/app/main.py:12")

    def test_a_chained_java_cause_replaces_the_wrapper(self):
        analysis = traces.analyse(
            "java.lang.RuntimeException: wrapper\n"
            "\tat com.x.A.run(A.java:10)\n"
            "Caused by: java.io.FileNotFoundException: /etc/config\n"
            "\tat com.x.B.load(B.java:22)\n"
        )
        self.assertIn("FileNotFoundException", analysis.error_class)

    def test_frameworks_are_detected(self):
        analysis = traces.analyse(self.CASES[1][2])
        self.assertEqual(analysis.framework, "react")

    def test_unrecognised_text_degrades_rather_than_throwing(self):
        analysis = traces.analyse("some entirely unstructured output")
        self.assertEqual(analysis.language, "unknown")
        self.assertLess(analysis.confidence, 0.5)

    def test_empty_input_is_safe(self):
        self.assertEqual(traces.analyse("").language, "unknown")


class RuleEngineTests(unittest.TestCase):
    def test_a_known_error_yields_a_runnable_patch(self):
        result = fallback.diagnose_trace(
            "Traceback (most recent call last):\n"
            '  File "/app/main.py", line 12, in <module>\n'
            "ModuleNotFoundError: No module named 'requests'"
        )
        self.assertEqual(result["engine"], "rules")
        self.assertIn("pip install requests", result["patch"])
        self.assertTrue(result["checks"])

    def test_placeholders_are_always_substituted(self):
        """A card containing a literal {mod} would be worse than no card."""
        for text in ("ModuleNotFoundError: No module named 'x'",
                     "Error: EADDRINUSE: address already in use :::3000",
                     "panic: runtime error: index out of range [3] with length 3",
                     "bash: frobnicate: command not found"):
            with self.subTest(text=text[:40]):
                result = fallback.diagnose_trace(text)
                blob = json.dumps(result)
                self.assertNotRegex(blob, r"\{[a-z_]+\}")

    def test_an_unknown_error_says_so_instead_of_inventing_a_cause(self):
        result = fallback.diagnose_trace("wibble wobble unknown output")
        self.assertEqual(result["confidence"], "low")
        self.assertIn("No rule matched", result["cause"])

    def test_signal_fallback_reads_a_matched_profile(self):
        pack = profiles.ProfilePack.load(ROOT / "profiles")
        candidates = [c.to_dict() for c in
                      pack.match({"color": "green", "kind": "grouped", "groups": [3], "gap_ms": 1400})]
        result = fallback.diagnose_signal({"canonical": "3-medium-green"}, candidates)
        self.assertEqual(result["state"], "bootloader-not-found")
        self.assertEqual(result["severity"], "critical")
        self.assertTrue(result["next_actions"])

    def test_signal_fallback_without_a_match_stays_honest(self):
        result = fallback.diagnose_signal({"canonical": "7-fast-magenta"}, [])
        self.assertEqual(result["state"], "unknown")
        self.assertEqual(result["confidence"], "low")
        self.assertIn("7-fast-magenta", result["meaning"])


class JsonRecoveryTests(unittest.TestCase):
    def test_clean_json_needs_no_repair(self):
        parsed, repairs = jsonish.extract_json('{"a": 1}')
        self.assertEqual(parsed, {"a": 1})
        self.assertEqual(repairs, [])

    def test_the_ways_small_models_actually_break_json(self):
        cases = [
            ('Here you go:\n```json\n{"a": 2}\n```', {"a": 2}),
            ('{"a": 3, "b": [1, 2,],}', {"a": 3, "b": [1, 2]}),
            ('{"a": 4, "b": {"c": "unterminated', {"a": 4, "b": {"c": "unterminated"}}),
            ("{'a': 5}", {"a": 5}),
            ('Sure! {"a": 6} Hope that helps.', {"a": 6}),
        ]
        for text, expected in cases:
            with self.subTest(text=text[:30]):
                parsed, repairs = jsonish.extract_json(text)
                self.assertEqual(parsed, expected)
                self.assertTrue(repairs, "a repair should be reported, not hidden")

    def test_braces_inside_strings_do_not_confuse_the_extractor(self):
        parsed, _ = jsonish.extract_json('{"patch": "sed -i \'s/{a}/{b}/\' f", "n": 1}')
        self.assertEqual(parsed["n"], 1)

    def test_unrecoverable_output_returns_none_rather_than_a_guess(self):
        parsed, repairs = jsonish.extract_json("I cannot help with that.")
        self.assertIsNone(parsed)
        self.assertTrue(repairs)


class QrTests(unittest.TestCase):
    PUBLISHED_TOTALS = {1: 26, 2: 44, 7: 196, 10: 346, 20: 1085, 25: 1588, 40: 3706}
    PUBLISHED_CAPACITY = {
        7: {"L": 156, "M": 124, "Q": 88, "H": 66},
        10: {"L": 274, "M": 216, "Q": 154, "H": 122},
        40: {"L": 2956, "M": 2334, "Q": 1666, "H": 1276},
    }

    def test_total_codewords_match_the_published_table(self):
        for version, expected in self.PUBLISHED_TOTALS.items():
            with self.subTest(version=version):
                self.assertEqual(qr._total_codewords(version), expected)

    def test_data_capacity_matches_the_published_table(self):
        for version, levels in self.PUBLISHED_CAPACITY.items():
            for level, expected in levels.items():
                with self.subTest(version=version, ec=level):
                    self.assertEqual(qr._capacity(version, level), expected)

    def test_matrix_geometry_and_finder_patterns(self):
        matrix = qr.encode("NETRA", "M")
        size = len(matrix)
        self.assertEqual(size, 21)
        self.assertTrue(all(len(row) == size for row in matrix))
        self.assertTrue(all(cell in (0, 1) for row in matrix for cell in row))
        for row, col in ((0, 0), (0, size - 7), (size - 7, 0)):
            self.assertEqual(matrix[row][col], 1)
            self.assertEqual(matrix[row + 1][col + 1], 0)
            self.assertEqual(matrix[row + 3][col + 3], 1)
        self.assertEqual(matrix[size - 8][8], 1, "the dark module is mandatory")

    def test_timing_patterns_alternate(self):
        matrix = qr.encode("NETRA timing check", "M")
        for i in range(8, len(matrix) - 8):
            self.assertEqual(matrix[6][i], 1 if i % 2 == 0 else 0)

    def test_version_grows_with_payload_and_with_error_correction(self):
        small = len(qr.encode("x" * 20, "L"))
        large = len(qr.encode("x" * 900, "L"))
        self.assertGreater(large, small)
        self.assertGreaterEqual(len(qr.encode("x" * 200, "H")), len(qr.encode("x" * 200, "L")))

    def test_encoding_is_deterministic(self):
        self.assertEqual(qr.encode("NETRA", "Q"), qr.encode("NETRA", "Q"))

    def test_utf8_payloads_are_encoded_as_bytes(self):
        matrix = qr.encode("état — 3 flashes", "M")
        self.assertGreater(len(matrix), 20)

    def test_oversized_payloads_raise_rather_than_truncate(self):
        with self.assertRaises(qr.QrError):
            qr.encode("x" * 3000, "H")

    def test_svg_output_is_self_contained_and_has_a_quiet_zone(self):
        svg = qr.to_svg(qr.encode("NETRA", "M"), module=4, quiet=4)
        self.assertTrue(svg.startswith("<svg"))
        self.assertIn("</svg>", svg)
        self.assertNotIn("http://", svg.replace('xmlns="http://www.w3.org/2000/svg"', ""))
        # 21 modules plus a 4-module quiet zone each side, at 4 px per module.
        self.assertTrue(svg.startswith('<svg xmlns="http://www.w3.org/2000/svg" width="116" height="116"'))
        self.assertIn('viewBox="0 0 116 116"', svg)


class HandoffTests(unittest.TestCase):
    def setUp(self):
        self.result = fallback.diagnose_trace(
            "Traceback (most recent call last):\n"
            '  File "/app/main.py", line 12, in <module>\n'
            "ModuleNotFoundError: No module named 'requests'"
        )
        self.bundle = handoff.build_bundle("screen", "ModuleNotFoundError", self.result,
                                           source_text="some captured text")

    def test_bundle_markdown_carries_the_whole_answer(self):
        markdown = self.bundle["markdown"]
        for expected in ("# NETRA", "Probable cause", "Next steps", "pip install requests",
                         "No network was used"):
            self.assertIn(expected, markdown)

    def test_files_are_written_with_a_runnable_patch(self):
        import tempfile
        with tempfile.TemporaryDirectory() as directory:
            written = handoff.write_bundle(self.bundle, Path(directory))
            self.assertEqual(len(written["files"]), 2)
            script = next(Path(p) for p in written["files"] if p.endswith(".sh"))
            self.assertTrue(script.read_text().startswith("#!/bin/sh"))
            self.assertIn("Read it before you run it", script.read_text())

    def test_a_diff_patch_is_not_written_as_a_shell_script(self):
        bundle = handoff.build_bundle("screen", "t", {"patch": "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b"})
        import tempfile
        with tempfile.TemporaryDirectory() as directory:
            written = handoff.write_bundle(bundle, Path(directory))
            self.assertTrue(any(p.endswith(".patch") for p in written["files"]))

    def test_qr_payload_is_trimmed_until_it_fits(self):
        big = dict(self.result)
        big["summary"] = "x" * 2000
        big["checks"] = ["y" * 400 for _ in range(6)]
        bundle = handoff.build_bundle("screen", "big", big)
        payload, dropped = handoff.qr_payload(bundle)
        encoded = json.dumps(payload, separators=(",", ":"))
        self.assertLessEqual(len(encoded), handoff.QR_SOFT_LIMIT)
        self.assertTrue(dropped, "what was dropped must be reported, not silently lost")

    def test_qr_render_reports_its_own_parameters(self):
        result = handoff.build_qr(self.bundle)
        self.assertIn("<svg", result["svg"])
        self.assertGreaterEqual(result["version"], 1)
        self.assertEqual(result["ec_level"], "M")


class HistoryTests(unittest.TestCase):
    def setUp(self):
        import tempfile
        self.directory = tempfile.TemporaryDirectory()
        self.history = History(Path(self.directory.name) / "h.db")

    def tearDown(self):
        self.directory.cleanup()

    def test_round_trip_preserves_the_payload(self):
        scan = self.history.add("signal", "ESP32 — SD missing", {"descriptor": {"groups": [3, 2]}},
                                engine="rules", severity="critical")
        fetched = self.history.get(scan["id"])
        self.assertEqual(fetched["payload"]["descriptor"]["groups"], [3, 2])
        self.assertEqual(fetched["severity"], "critical")

    def test_listing_is_newest_first_and_filterable(self):
        self.history.add("screen", "one", {})
        self.history.add("signal", "two", {})
        self.assertEqual([s["title"] for s in self.history.list()], ["two", "one"])
        self.assertEqual([s["title"] for s in self.history.list(mode="screen")], ["one"])

    def test_stats_count_by_mode(self):
        self.history.add("screen", "a", {})
        self.history.add("screen", "b", {})
        self.history.add("signal", "c", {})
        self.assertEqual(self.history.stats(), {"total": 3, "by_mode": {"screen": 2, "signal": 1}})

    def test_delete_and_clear(self):
        scan = self.history.add("screen", "x", {})
        self.assertTrue(self.history.delete(scan["id"]))
        self.assertFalse(self.history.delete(scan["id"]))
        self.history.add("screen", "y", {})
        self.assertEqual(self.history.clear(), 1)


class LoopbackTests(unittest.TestCase):
    """The one claim that must never be quietly false."""

    def test_non_loopback_model_endpoints_are_refused_at_construction(self):
        for url in ("http://example.com:8081", "https://api.openai.com",
                    "http://192.168.1.50:8081", "http://10.0.0.1"):
            with self.subTest(url=url):
                with self.assertRaises(NonLoopbackEndpoint):
                    LlamaClient(url)

    def test_loopback_endpoints_are_accepted(self):
        for url in ("http://127.0.0.1:8081", "http://localhost:8081", "http://[::1]:8081"):
            with self.subTest(url=url):
                LlamaClient(url)

    def test_an_absent_model_is_reported_not_raised(self):
        info = LlamaClient("http://127.0.0.1:9").info()
        self.assertFalse(info.available)
        self.assertTrue(info.detail)

    def test_model_metadata_is_read_from_the_filename(self):
        self.assertEqual(_quantisation_from_name("Qwen3-1.7B-Q4_K_M.gguf"), "Q4_K_M")
        self.assertEqual(_parameters_from_name("Qwen3-1.7B-Q4_K_M.gguf"), "1.7B")
        self.assertEqual(_quantisation_from_name("model.gguf"), "")


class PromptTests(unittest.TestCase):
    def test_screen_prompt_carries_the_parse_and_the_uncertainty(self):
        analysis = traces.analyse(
            "Traceback (most recent call last):\n"
            '  File "/app/main.py", line 12, in <module>\n'
            "ModuleNotFoundError: No module named 'requests'"
        ).to_dict()
        messages = screen_messages("raw text here", analysis, {
            "frames_used": 18, "mean_agreement": 0.91,
            "uncertain_tokens": [{"text": "gateway", "agreement": 0.4}],
        })
        self.assertEqual(len(messages), 2)
        user = messages[1]["content"]
        self.assertIn("ModuleNotFoundError", user)
        self.assertIn("18", user)
        self.assertIn("gateway", user)
        self.assertIn("low-agreement", user)

    def test_signal_prompt_states_plainly_when_nothing_matched(self):
        messages = signal_messages({"canonical": "5-fast-blue", "color": "blue"}, [])
        user = messages[1]["content"]
        self.assertIn("CONFIRMED MATCH: none", user)
        self.assertIn("unidentified", user)

    def test_weak_candidates_are_never_offered_as_identifications(self):
        """Regression guard for a bug found against the real 1.7B.

        A single flat "CANDIDATES" list let the model report a 0.61 weak match
        on a device of an entirely different colour as a positive
        identification. Weak candidates must be under their own heading, marked
        as not identifications, and never under CONFIRMED MATCH.
        """
        weak = [{
            "device_name": "Digital Check Scanner", "state": "slow-blink",
            "score": 0.6086, "verdict": "weak", "summary": "Slow Blink",
            "action": "Just faster than a one-second cadence.",
        }]
        user = signal_messages({"canonical": "7-medium-magenta", "color": "magenta"}, weak)[1]["content"]
        self.assertIn("CONFIRMED MATCH: none", user)
        self.assertIn("BELOW THRESHOLD", user)
        self.assertIn("NOT identifications", user)
        confirmed_section = user.split("BELOW THRESHOLD")[0]
        self.assertNotIn("Digital Check Scanner", confirmed_section)

    def test_confirmed_matches_are_offered_for_naming(self):
        strong = [{
            "device_name": "ESP32-CAM Development Board", "state": "sd-card-not-found",
            "score": 1.0, "verdict": "match", "summary": "SD card not found",
            "action": "Re-seat the card.",
        }]
        user = signal_messages({"canonical": "3-then-2-fast-red"}, strong)[1]["content"]
        self.assertIn("CONFIRMED MATCH — you may name this device", user)
        self.assertIn("ESP32-CAM", user)

    def test_both_prompts_demand_json(self):
        for messages in (screen_messages("x", {}, {}), signal_messages({}, [])):
            self.assertIn("JSON", messages[0]["content"])


class ConfigTests(unittest.TestCase):
    def test_defaults_are_loopback_and_local(self):
        config = Config()
        self.assertEqual(config.host, "127.0.0.1")
        self.assertTrue(config.llama_url.startswith("http://127.0.0.1"))

    def test_environment_overrides_apply(self):
        import os
        os.environ["NETRA_PORT"] = "9111"
        try:
            self.assertEqual(Config.from_env().port, 9111)
        finally:
            del os.environ["NETRA_PORT"]


if __name__ == "__main__":
    unittest.main(verbosity=2)
