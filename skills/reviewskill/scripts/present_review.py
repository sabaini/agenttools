#!/usr/bin/env python3
"""Render a Markdown review report to HTML and optionally open it in a browser.

This script is intentionally dependency-free. It renders the Markdown subset that
review reports use: headings, paragraphs, nested lists, task items, block quotes,
fenced code, tables, and inline code, emphasis, strikethrough, links, and images.
Raw HTML is never passed through, and link and image targets are restricted to a
small set of URL schemes.
"""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import sys
import webbrowser
from pathlib import Path

CSS = """
:root {
  color-scheme: light dark;
  --bg: #f6f8fa;
  --fg: #1f2328;
  --muted: #656d76;
  --border: #d0d7de;
  --code-bg: #f0f3f6;
  --panel: #ffffff;
  --accent: #0969da;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117;
    --fg: #e6edf3;
    --muted: #8b949e;
    --border: #30363d;
    --code-bg: #161b22;
    --panel: #010409;
    --accent: #58a6ff;
  }
}
body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font: 16px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
}
main {
  box-sizing: border-box;
  max-width: 980px;
  margin: 0 auto;
  padding: 2.5rem 1.25rem 4rem;
  background: var(--panel);
  min-height: 100vh;
}
h1, h2, h3, h4, h5, h6 {
  line-height: 1.25;
  margin: 1.6em 0 0.6em;
}
h1 {
  margin-top: 0;
  padding-bottom: 0.35em;
  border-bottom: 1px solid var(--border);
}
p { margin: 0.65rem 0; }
pre, code {
  font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace;
}
code {
  background: var(--code-bg);
  border-radius: 0.25rem;
  padding: 0.12rem 0.28rem;
}
pre {
  overflow: auto;
  background: var(--code-bg);
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  padding: 1rem;
}
pre code {
  background: transparent;
  padding: 0;
  border-radius: 0;
}
blockquote {
  margin-left: 0;
  padding-left: 1rem;
  color: var(--muted);
  border-left: 0.25rem solid var(--border);
}
hr {
  border: 0;
  border-top: 1px solid var(--border);
  margin: 2rem 0;
}
a { color: var(--accent); }
img { max-width: 100%; }
table { border-collapse: collapse; width: 100%; margin: 1rem 0; }
th, td { border: 1px solid var(--border); padding: 0.45rem 0.6rem; vertical-align: top; }
ul, ol { padding-left: 1.6rem; }
li { margin: 0.25rem 0; }
li.task { list-style: none; margin-left: -1.3rem; }
"""


def has_gui() -> bool:
    if sys.platform.startswith("linux"):
        return bool(os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"))
    return True


def escape(value: str) -> str:
    return html.escape(value, quote=True)


# --- inline rendering -----------------------------------------------------

LINK_SCHEMES = {"http", "https", "mailto", "file"}
IMAGE_SCHEMES = {"http", "https", "file"}
SAFE_DATA_IMAGE_RE = re.compile(r"^data:image/(png|gif|jpe?g|webp);", re.IGNORECASE)
SCHEME_RE = re.compile(r"^([a-zA-Z][a-zA-Z0-9+.-]*):")
CONTROL_OR_SPACE_RE = re.compile(r"[\x00-\x20\x7f]+")

# A backslash-escaped backtick does not open a code span.
CODE_SPAN_RE = re.compile(r"(?<![`\\])(`+)(?!`)(.+?)(?<!`)\1(?!`)", re.DOTALL)
BACKSLASH_ESCAPE_RE = re.compile(r"\\([!-/:-@\[-`{-~])")
_LINK_TARGET = r"\(\s*(<[^<>\n]*>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s+\"([^\"]*)\")?\s*\)"
IMAGE_RE = re.compile(r"!\[([^\]\[]*)\]" + _LINK_TARGET)
LINK_RE = re.compile(r"\[((?:[^\]\[]|\[[^\]\[]*\])*)\]" + _LINK_TARGET)
ANGLE_AUTOLINK_RE = re.compile(r"<((?:https?://|mailto:)[^\s<>]+)>")
BARE_URL_RE = re.compile(r"(?<![\w/])https?://[^\s<>]+")
PLACEHOLDER_RE = re.compile("\x00(\\d+)\x00")

EMPHASIS_RULES = (
    (re.compile(r"\*\*(?=\S)(.+?)(?<=\S)\*\*", re.DOTALL), "strong"),
    (re.compile(r"(?<!\w)__(?=\S)(.+?)(?<=\S)__(?!\w)", re.DOTALL), "strong"),
    (re.compile(r"(?<!\*)\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?!\*)", re.DOTALL), "em"),
    (re.compile(r"(?<!\w)_(?=[^\s_])(.+?)(?<=[^\s_])_(?!\w)", re.DOTALL), "em"),
    (re.compile(r"~~(?=\S)(.+?)(?<=\S)~~", re.DOTALL), "del"),
)


def is_safe_url(value: str, kind: str) -> bool:
    """Allow relative targets and a small set of schemes; reject script-like URLs."""
    trimmed = value.strip()
    if not trimmed:
        return False
    if trimmed.startswith(("#", "/", "./", "../")):
        return True
    compact = CONTROL_OR_SPACE_RE.sub("", trimmed)
    match = SCHEME_RE.match(compact)
    if not match:
        return True
    scheme = match.group(1).lower()
    if kind == "image":
        if scheme == "data":
            return bool(SAFE_DATA_IMAGE_RE.match(compact))
        return scheme in IMAGE_SCHEMES
    return scheme in LINK_SCHEMES


def render_inline(text: str, allow_links: bool = True) -> str:
    """Render inline Markdown to HTML, escaping everything that is not markup."""
    stash: list[str] = []
    # Drop any stray NUL so user text can never forge a placeholder.
    rendered = _render_inline(text.replace("\x00", ""), allow_links, stash)
    while PLACEHOLDER_RE.search(rendered):
        rendered = PLACEHOLDER_RE.sub(lambda match: stash[int(match.group(1))], rendered)
    return rendered


def _render_inline(text: str, allow_links: bool, stash: list[str]) -> str:
    """Render one nesting level, leaving finished HTML behind as placeholders.

    Finished fragments go into ``stash`` and are replaced by NUL-delimited
    indexes so later rules cannot touch them. Link labels are rendered by a
    nested call that shares the stash: a label may already hold placeholders
    for its code spans, images and escapes, and they must stay resolvable.
    """

    def hold(fragment: str) -> str:
        stash.append(fragment)
        return f"\x00{len(stash) - 1}\x00"

    def target_of(raw: str) -> str:
        return raw[1:-1] if raw.startswith("<") and raw.endswith(">") else raw

    def title_attr(title: str | None) -> str:
        return f' title="{escape(title)}"' if title else ""

    def code_span(match: re.Match[str]) -> str:
        content = match.group(2)
        if len(content) > 2 and content[0] == " " and content[-1] == " " and content.strip():
            content = content[1:-1]
        return hold(f"<code>{escape(content)}</code>")

    def image(match: re.Match[str]) -> str:
        alt, href, title = match.group(1), target_of(match.group(2)), match.group(3)
        if not is_safe_url(href, "image"):
            return hold(escape(alt))
        return hold(f'<img src="{escape(href)}" alt="{escape(alt)}"{title_attr(title)}>')

    def link(match: re.Match[str]) -> str:
        label = _render_inline(match.group(1), False, stash)
        href, title = target_of(match.group(2)), match.group(3)
        if not is_safe_url(href, "link"):
            return hold(label)
        return hold(f'<a href="{escape(href)}"{title_attr(title)}>{label}</a>')

    def autolink(match: re.Match[str]) -> str:
        url = match.group(1)
        return hold(f'<a href="{escape(url)}">{escape(url)}</a>')

    def bare_url(match: re.Match[str]) -> str:
        url = match.group(0)
        trailing = ""
        while url and (url[-1] in ".,;:!?\"'" or (url[-1] == ")" and url.count(")") > url.count("("))):
            trailing = url[-1] + trailing
            url = url[:-1]
        return hold(f'<a href="{escape(url)}">{escape(url)}</a>') + trailing

    text = CODE_SPAN_RE.sub(code_span, text)
    text = BACKSLASH_ESCAPE_RE.sub(lambda match: hold(escape(match.group(1))), text)
    text = IMAGE_RE.sub(image, text)
    if allow_links:
        text = LINK_RE.sub(link, text)
        text = ANGLE_AUTOLINK_RE.sub(autolink, text)
        text = BARE_URL_RE.sub(bare_url, text)

    text = escape(text)
    for pattern, tag in EMPHASIS_RULES:
        text = pattern.sub(rf"<{tag}>\1</{tag}>", text)
    return text


# --- block rendering ------------------------------------------------------

FENCE_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)")
HEADING_RE = re.compile(r"^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$")
HR_RE = re.compile(r"^ {0,3}([-*_])(?:\s*\1){2,}\s*$")
LIST_ITEM_RE = re.compile(r"^(\s*)([-*+]|\d{1,9}[.)])(\s+|$)(.*)$")
QUOTE_RE = re.compile(r"^ {0,3}>\s?(.*)$")
TABLE_DELIMITER_RE = re.compile(r"^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$")
TASK_RE = re.compile(r"^\[([ xX])\]\s+(.*)$", re.DOTALL)
CELL_SPLIT_RE = re.compile(r"(?<!\\)\|")


def indent_of(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def split_table_row(line: str) -> list[str]:
    row = line.strip()
    if row.startswith("|"):
        row = row[1:]
    if row.endswith("|") and not row.endswith("\\|"):
        row = row[:-1]
    return [cell.strip().replace("\\|", "|") for cell in CELL_SPLIT_RE.split(row)]


def is_table_start(lines: list[str], index: int) -> bool:
    if index + 1 >= len(lines) or "|" not in lines[index]:
        return False
    delimiter = lines[index + 1]
    if "-" not in delimiter or not TABLE_DELIMITER_RE.match(delimiter):
        return False
    return len(split_table_row(lines[index])) == len(split_table_row(delimiter))


def starts_block(lines: list[str], index: int) -> bool:
    """Whether the line begins a block that interrupts a paragraph or list item."""
    line = lines[index]
    return bool(
        FENCE_RE.match(line)
        or HEADING_RE.match(line)
        or HR_RE.match(line)
        or QUOTE_RE.match(line)
        or LIST_ITEM_RE.match(line)
        or is_table_start(lines, index)
    )


def render_table(lines: list[str], index: int) -> tuple[str, int]:
    header = split_table_row(lines[index])
    aligns: list[str] = []
    for cell in split_table_row(lines[index + 1]):
        left, right = cell.startswith(":"), cell.endswith(":")
        aligns.append("center" if left and right else "right" if right else "left" if left else "")

    def cell_html(tag: str, column: int, content: str) -> str:
        align = aligns[column] if column < len(aligns) else ""
        style = f' style="text-align: {align}"' if align else ""
        return f"<{tag}{style}>{render_inline(content)}</{tag}>"

    out = ["<table>", "<thead>", "<tr>"]
    out.extend(cell_html("th", column, cell) for column, cell in enumerate(header))
    out.extend(["</tr>", "</thead>", "<tbody>"])
    index += 2
    while index < len(lines) and lines[index].strip() and "|" in lines[index]:
        cells = split_table_row(lines[index])
        cells = (cells + [""] * len(header))[: len(header)]
        out.append("<tr>" + "".join(cell_html("td", column, cell) for column, cell in enumerate(cells)) + "</tr>")
        index += 1
    out.extend(["</tbody>", "</table>"])
    return "\n".join(out), index


def render_list(lines: list[str], index: int) -> tuple[str, int]:
    first = LIST_ITEM_RE.match(lines[index])
    assert first is not None
    base_indent = len(first.group(1))
    ordered = first.group(2)[0].isdigit()
    items: list[str] = []

    while index < len(lines):
        match = LIST_ITEM_RE.match(lines[index])
        if not match or len(match.group(1)) != base_indent or match.group(2)[0].isdigit() != ordered:
            break
        content_indent = base_indent + len(match.group(2)) + max(1, min(len(match.group(3)), 4))
        item_lines = [match.group(4)]
        index += 1
        previous_blank = False
        while index < len(lines):
            line = lines[index]
            if not line.strip():
                # A blank line stays in the item only if indented content follows.
                following = index + 1
                while following < len(lines) and not lines[following].strip():
                    following += 1
                if following < len(lines) and indent_of(lines[following]) > base_indent:
                    item_lines.append("")
                    index += 1
                    previous_blank = True
                    continue
                break
            if indent_of(line) > base_indent:
                item_lines.append(line[min(indent_of(line), content_indent) :])
            elif not previous_blank and not starts_block(lines, index):
                item_lines.append(line.strip())  # lazy continuation of the item's paragraph
            else:
                break
            previous_blank = False
            index += 1

        css_class = ""
        task = TASK_RE.match(item_lines[0])
        if task:
            box = "☑" if task.group(1).lower() == "x" else "☐"
            item_lines[0] = f"{box} {task.group(2)}"
            css_class = ' class="task"'
        rendered = render_blocks(item_lines)
        if rendered.startswith("<p>") and rendered.count("<p>") == 1:
            # Tight item: drop the paragraph wrapper around the leading text.
            rendered = rendered[3:].replace("</p>", "", 1)
        items.append(f"<li{css_class}>{rendered}</li>")

        # Blank lines between sibling items do not end the list.
        following = index
        while following < len(lines) and not lines[following].strip():
            following += 1
        if following < len(lines) and following != index:
            sibling = LIST_ITEM_RE.match(lines[following])
            if sibling and len(sibling.group(1)) == base_indent and sibling.group(2)[0].isdigit() == ordered:
                index = following

    if ordered:
        number = int(first.group(2)[:-1])
        opening = "<ol>" if number == 1 else f'<ol start="{number}">'
        return opening + "\n" + "\n".join(items) + "\n</ol>", index
    return "<ul>\n" + "\n".join(items) + "\n</ul>", index


def render_blocks(lines: list[str]) -> str:
    out: list[str] = []
    index = 0
    while index < len(lines):
        line = lines[index]
        if not line.strip():
            index += 1
            continue

        fence = FENCE_RE.match(line)
        if fence:
            marker, language = fence.group(1), fence.group(2)
            code: list[str] = []
            index += 1
            while index < len(lines):
                closing = FENCE_RE.match(lines[index])
                if (
                    closing
                    and closing.group(1)[0] == marker[0]
                    and len(closing.group(1)) >= len(marker)
                    and not lines[index].strip().strip(marker[0])
                ):
                    index += 1
                    break
                code.append(lines[index])
                index += 1
            css_class = f' class="language-{escape(language)}"' if language else ""
            out.append(f"<pre><code{css_class}>" + escape("\n".join(code)) + "</code></pre>")
            continue

        heading = HEADING_RE.match(line)
        if heading:
            level = len(heading.group(1))
            out.append(f"<h{level}>{render_inline(heading.group(2))}</h{level}>")
            index += 1
            continue

        if HR_RE.match(line):
            out.append("<hr>")
            index += 1
            continue

        if QUOTE_RE.match(line):
            quoted: list[str] = []
            while index < len(lines):
                quote = QUOTE_RE.match(lines[index])
                if not quote:
                    break
                quoted.append(quote.group(1))
                index += 1
            out.append("<blockquote>\n" + render_blocks(quoted) + "\n</blockquote>")
            continue

        if is_table_start(lines, index):
            table, index = render_table(lines, index)
            out.append(table)
            continue

        if LIST_ITEM_RE.match(line):
            rendered, index = render_list(lines, index)
            out.append(rendered)
            continue

        paragraph = [line.strip()]
        index += 1
        while index < len(lines) and lines[index].strip() and not starts_block(lines, index):
            paragraph.append(lines[index].strip())
            index += 1
        out.append("<p>" + render_inline("\n".join(paragraph)) + "</p>")

    return "\n".join(out)


def render_markdown(markdown: str) -> str:
    """Render the supported Markdown subset to HTML without passing raw HTML through."""
    return render_blocks(markdown.expandtabs(4).splitlines())


def infer_title(markdown: str, fallback: str) -> str:
    for line in markdown.splitlines():
        if line.startswith("# "):
            title = line[2:].strip()
            if title:
                return title
    return fallback


def default_html_path(markdown_path: Path) -> Path:
    if markdown_path.suffix.lower() in {".md", ".markdown"}:
        return markdown_path.with_suffix(".html")
    return markdown_path.with_name(markdown_path.name + ".html")


def build_html(markdown: str, title: str) -> str:
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: file: http: https:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>{escape(title)}</title>
<style>{CSS}</style>
</head>
<body>
<main>
{render_markdown(markdown)}
</main>
</body>
</html>
"""


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Render a Markdown review report to HTML and optionally open it in a browser.",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("review_markdown", help="Path to the review Markdown file.")
    parser.add_argument("--html-path", help="Where to write the generated HTML file. Defaults to sibling .html file.")
    parser.add_argument("--no-open", action="store_true", help="Write HTML but do not open a browser.")
    parser.add_argument("--json", action="store_true", help="Print a machine-readable JSON summary.")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    markdown_path = Path(args.review_markdown).expanduser().resolve()
    if not markdown_path.exists():
        print(f"present_review.py: error: review file not found: {markdown_path}", file=sys.stderr)
        return 2
    if not markdown_path.is_file():
        print(f"present_review.py: error: review path is not a file: {markdown_path}", file=sys.stderr)
        return 2

    html_path = Path(args.html_path).expanduser().resolve() if args.html_path else default_html_path(markdown_path)
    markdown = markdown_path.read_text(encoding="utf-8", errors="replace")
    title = infer_title(markdown, markdown_path.name)
    document = build_html(markdown, title)

    html_path.parent.mkdir(parents=True, exist_ok=True)
    html_path.write_text(document, encoding="utf-8")

    # "reason" says why the browser was not opened; it is None when it was.
    if args.no_open:
        opened, reason, message = False, "no-open", "Browser opening was disabled."
    elif not has_gui():
        opened, reason, message = False, "no-gui", "No GUI detected; not opening browser."
    elif webbrowser.open(html_path.as_uri(), new=1):
        opened, reason, message = True, None, "Opened review in browser."
    else:
        opened, reason, message = False, "open-failed", "Could not open browser automatically; open the HTML file manually."

    if args.json:
        print(
            json.dumps(
                {
                    "markdown_path": str(markdown_path),
                    "html_path": str(html_path),
                    "opened": opened,
                    "reason": reason,
                    "message": message,
                },
                indent=2,
            )
        )
    else:
        print(f"HTML written: {html_path}")
        if not args.no_open:
            print(message)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
