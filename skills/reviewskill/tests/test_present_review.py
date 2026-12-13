"""Tests for scripts/present_review.py.

Run from the skill directory with: python3 -m unittest discover -s tests
"""

from __future__ import annotations

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SKILL_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SKILL_DIR / "scripts"))

import present_review  # noqa: E402

inline = present_review.render_inline
render = present_review.render_markdown


class InlineTests(unittest.TestCase):
    def test_code_emphasis_and_strikethrough(self) -> None:
        self.assertEqual(inline("use `a < b` here"), "use <code>a &lt; b</code> here")
        self.assertEqual(inline("``a ` b``"), "<code>a ` b</code>")
        self.assertEqual(inline("**bold** and __bold__"), "<strong>bold</strong> and <strong>bold</strong>")
        self.assertEqual(inline("*em* and _em_"), "<em>em</em> and <em>em</em>")
        self.assertEqual(inline("**`code`** ~~gone~~"), "<strong><code>code</code></strong> <del>gone</del>")

    def test_text_that_only_looks_like_markup_is_left_alone(self) -> None:
        self.assertEqual(inline("snake_case_name and a_b_c"), "snake_case_name and a_b_c")
        self.assertEqual(inline("2 * 3 * 4"), "2 * 3 * 4")
        self.assertEqual(inline(r"\*not em\* and \`not code\`"), "*not em* and `not code`")
        self.assertEqual(inline("`**not bold**` and `[x](y)`"), "<code>**not bold**</code> and <code>[x](y)</code>")

    def test_raw_html_is_escaped(self) -> None:
        self.assertEqual(
            inline('<script>alert("x")</script> & <b>'),
            "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &lt;b&gt;",
        )

    def test_links(self) -> None:
        self.assertEqual(
            inline('[the **docs**](https://example.com/a?b=1&c=2 "Docs")'),
            '<a href="https://example.com/a?b=1&amp;c=2" title="Docs">the <strong>docs</strong></a>',
        )
        self.assertEqual(inline("[file](./src/app_main.py)"), '<a href="./src/app_main.py">file</a>')
        self.assertEqual(inline("<https://x.y/z>"), '<a href="https://x.y/z">https://x.y/z</a>')
        self.assertEqual(
            inline("see https://example.com/a_(b), then"),
            'see <a href="https://example.com/a_(b)">https://example.com/a_(b)</a>, then',
        )
        self.assertEqual(
            inline("(https://example.com/x_y)."), '(<a href="https://example.com/x_y">https://example.com/x_y</a>).'
        )

    def test_link_labels_keep_code_images_and_escapes(self) -> None:
        self.assertEqual(
            inline("[`prepare_review.py`](./prepare_review.py)"),
            '<a href="./prepare_review.py"><code>prepare_review.py</code></a>',
        )
        # Earlier fragments must not shift what a later label resolves to.
        self.assertEqual(
            inline("`first` and [`second` \\*lit\\*](./x) and `third`"),
            '<code>first</code> and <a href="./x"><code>second</code> *lit*</a> and <code>third</code>',
        )
        self.assertEqual(
            inline("[![badge](./b.png)](https://example.com)"),
            '<a href="https://example.com"><img src="./b.png" alt="badge"></a>',
        )
        self.assertEqual(
            inline("**[`run()`](./a.py)** then [*em* `c`](./b.py)"),
            '<strong><a href="./a.py"><code>run()</code></a></strong> then <a href="./b.py"><em>em</em> <code>c</code></a>',
        )
        self.assertEqual(inline("[bad `label`](javascript:alert(1))"), "bad <code>label</code>")

    def test_unsafe_targets_are_dropped_but_labels_kept(self) -> None:
        self.assertEqual(inline("[click](javascript:alert(1))"), "click")
        self.assertEqual(inline("[click](JaVaScRiPt:alert)"), "click")
        self.assertEqual(inline("[click](data:text/html;base64,AAAA)"), "click")
        self.assertEqual(inline('[x](https://a.b/"onmouseover="alert)'), '<a href="https://a.b/&quot;onmouseover=&quot;alert">x</a>')
        self.assertEqual(inline("![alt <b>](javascript:alert)"), "alt &lt;b&gt;")
        self.assertEqual(inline("![ok](./a.png)"), '<img src="./a.png" alt="ok">')
        self.assertEqual(inline("![ok](data:image/png;base64,AAAA)"), '<img src="data:image/png;base64,AAAA" alt="ok">')
        self.assertEqual(inline("![no](data:image/svg+xml;base64,AAAA)"), "no")

    def test_is_safe_url(self) -> None:
        safe = present_review.is_safe_url
        for url in ("#top", "/abs", "./rel", "../up", "relative/path.md", "https://x", "mailto:a@b", "file:///tmp/x"):
            self.assertTrue(safe(url, "link"), url)
        for url in ("", "  ", "javascript:x", "java\tscript:x", " vbscript:x", "data:text/html,x", "ftp://x"):
            self.assertFalse(safe(url, "link"), url)
        self.assertFalse(safe("mailto:a@b", "image"))

    def test_placeholders_cannot_be_forged(self) -> None:
        self.assertEqual(inline("\x000\x00 `code`"), "0 <code>code</code>")


class BlockTests(unittest.TestCase):
    def test_headings_paragraphs_and_rules(self) -> None:
        html = render("# Review: `main` <x>\n\nfirst line\nsecond line\n\n---\n####### not a heading\n")
        self.assertEqual(
            html,
            "<h1>Review: <code>main</code> &lt;x&gt;</h1>\n"
            "<p>first line\nsecond line</p>\n"
            "<hr>\n"
            "<p>####### not a heading</p>",
        )

    def test_review_finding_list(self) -> None:
        html = render(
            "### high: Lost update\n"
            "- Location: `core.ts:548`\n"
            "- Evidence: uses a timestamp\n"
            "  for the temp path\n"
            "    - nested **bullet**\n"
            "- [x] done\n"
            "- [ ] open\n"
        )
        self.assertEqual(
            html,
            "<h3>high: Lost update</h3>\n"
            "<ul>\n"
            "<li>Location: <code>core.ts:548</code></li>\n"
            "<li>Evidence: uses a timestamp\nfor the temp path\n"
            "<ul>\n<li>nested <strong>bullet</strong></li>\n</ul></li>\n"
            '<li class="task">☑ done</li>\n'
            '<li class="task">☐ open</li>\n'
            "</ul>",
        )

    def test_ordered_lists_loose_items_and_code_inside_items(self) -> None:
        html = render("3. third\n4. fourth\n\n   more text\n\n   ```py\n   print('<x>')\n   ```\n\nafter\n")
        self.assertEqual(
            html,
            '<ol start="3">\n'
            "<li>third</li>\n"
            "<li><p>fourth</p>\n<p>more text</p>\n"
            '<pre><code class="language-py">print(&#x27;&lt;x&gt;&#x27;)</code></pre></li>\n'
            "</ol>\n"
            "<p>after</p>",
        )

    def test_list_types_and_blank_separated_siblings(self) -> None:
        html = render("- a\n\n- b\n1. one\n")
        self.assertEqual(html, "<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n<ol>\n<li>one</li>\n</ol>")
        self.assertEqual(render("text\n- item\nlazy tail\n"), "<p>text</p>\n<ul>\n<li>item\nlazy tail</li>\n</ul>")

    def test_fenced_code_is_literal(self) -> None:
        html = render("```diff\n- old `x` <b>\n+ **new**\n# not a heading\n```\n")
        self.assertEqual(
            html,
            '<pre><code class="language-diff">- old `x` &lt;b&gt;\n+ **new**\n# not a heading</code></pre>',
        )
        nested = render("````\n```\ninner\n```\n````\ntail\n")
        self.assertEqual(nested, "<pre><code>```\ninner\n```</code></pre>\n<p>tail</p>")
        self.assertEqual(render("~~~\nunterminated <x>\n"), "<pre><code>unterminated &lt;x&gt;</code></pre>")

    def test_tables(self) -> None:
        html = render("| Severity | Count | Note |\n|:--|--:|:-:|\n| high | 1 | `a\\|b` |\n| low | 2 |\nafter\n")
        self.assertIn('<th style="text-align: left">Severity</th>', html)
        self.assertIn('<th style="text-align: right">Count</th>', html)
        self.assertIn('<td style="text-align: center"><code>a|b</code></td>', html)
        self.assertIn(
            '<tr><td style="text-align: left">low</td><td style="text-align: right">2</td>'
            '<td style="text-align: center"></td></tr>',
            html,
        )
        self.assertTrue(html.endswith("</table>\n<p>after</p>"))
        self.assertEqual(render("a | b\nplain text\n"), "<p>a | b\nplain text</p>")

    def test_blockquotes_contain_blocks(self) -> None:
        self.assertEqual(
            render("> quoted **text**\n> - item\n"),
            "<blockquote>\n<p>quoted <strong>text</strong></p>\n<ul>\n<li>item</li>\n</ul>\n</blockquote>",
        )


class DocumentTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name).resolve()
        self.report = self.dir / "review.md"
        self.report.write_text("# Review: <demo>\n\n- uses `code`\n", encoding="utf-8")

    def run_main(self, *args: str) -> tuple[int, str, str]:
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = present_review.main([*args])
        return code, stdout.getvalue(), stderr.getvalue()

    def test_document_has_a_restrictive_csp_and_escaped_title(self) -> None:
        document = present_review.build_html("# T\n", "<title> & more")
        self.assertIn("<title>&lt;title&gt; &amp; more</title>", document)
        self.assertIn("default-src 'none'", document)
        self.assertNotIn("script-src", document)
        self.assertIn("<h1>T</h1>", document)

    def test_default_html_path(self) -> None:
        self.assertEqual(present_review.default_html_path(Path("/r/review.md")), Path("/r/review.html"))
        self.assertEqual(present_review.default_html_path(Path("/r/review.MARKDOWN")), Path("/r/review.html"))
        self.assertEqual(present_review.default_html_path(Path("/r/review.txt")), Path("/r/review.txt.html"))

    def test_no_open_writes_html_and_reports_json(self) -> None:
        with mock.patch.object(present_review.webbrowser, "open") as opener:
            code, stdout, _ = self.run_main(str(self.report), "--no-open", "--json")
        opener.assert_not_called()
        self.assertEqual(code, 0)
        html_path = self.dir / "review.html"
        self.assertEqual(
            json.loads(stdout),
            {
                "markdown_path": str(self.report),
                "html_path": str(html_path),
                "opened": False,
                "reason": "no-open",
                "message": "Browser opening was disabled.",
            },
        )
        document = html_path.read_text(encoding="utf-8")
        self.assertIn("<title>Review: &lt;demo&gt;</title>", document)
        self.assertIn("<li>uses <code>code</code></li>", document)

    def test_browser_outcomes(self) -> None:
        target = self.dir / "out" / "custom.html"
        with mock.patch.object(present_review, "has_gui", return_value=True), mock.patch.object(
            present_review.webbrowser, "open", return_value=True
        ) as opener:
            code, stdout, _ = self.run_main(str(self.report), "--html-path", str(target), "--json")
        self.assertEqual(code, 0)
        opener.assert_called_once_with(target.as_uri(), new=1)
        self.assertEqual((json.loads(stdout)["opened"], json.loads(stdout)["reason"]), (True, None))
        self.assertTrue(target.is_file())

        with mock.patch.object(present_review, "has_gui", return_value=True), mock.patch.object(
            present_review.webbrowser, "open", return_value=False
        ):
            _, stdout, _ = self.run_main(str(self.report), "--json")
        self.assertEqual(json.loads(stdout)["reason"], "open-failed")

        with mock.patch.object(present_review, "has_gui", return_value=False), mock.patch.object(
            present_review.webbrowser, "open"
        ) as opener:
            _, stdout, _ = self.run_main(str(self.report))
        opener.assert_not_called()
        self.assertEqual(stdout, f"HTML written: {self.dir / 'review.html'}\nNo GUI detected; not opening browser.\n")

    def test_missing_report_is_an_error(self) -> None:
        code, _, stderr = self.run_main(str(self.dir / "nope.md"), "--no-open")
        self.assertEqual(code, 2)
        self.assertIn("review file not found", stderr)
        code, _, stderr = self.run_main(str(self.dir), "--no-open")
        self.assertEqual(code, 2)
        self.assertIn("not a file", stderr)


if __name__ == "__main__":
    unittest.main()
