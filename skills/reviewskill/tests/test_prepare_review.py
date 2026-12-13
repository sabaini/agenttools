"""Tests for scripts/prepare_review.py.

Run from the skill directory with: python3 -m unittest discover -s tests
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SKILL_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SKILL_DIR / "scripts"))

import prepare_review  # noqa: E402

BUNDLED_RUBRIC_IDS = sorted(path.stem for path in (SKILL_DIR / "rubrics").glob("review-*.md"))


def git(repo: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", *args],
        cwd=repo,
        check=True,
        text=True,
        capture_output=True,
    )
    return result.stdout


class RepoTestCase(unittest.TestCase):
    """Provides a temporary git repository with one commit on ``main``."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name).resolve() / "repo"
        self.repo.mkdir()
        git(self.repo, "init", "-q", "-b", "main")
        self.write("app.py", "value = 1\n")
        git(self.repo, "add", ".")
        git(self.repo, "commit", "-q", "-m", "initial")

    def write(self, relative: str, content: str | bytes) -> Path:
        path = self.repo / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(content, bytes):
            path.write_bytes(content)
        else:
            path.write_text(content, encoding="utf-8")
        return path

    def feature_branch(self) -> None:
        git(self.repo, "checkout", "-q", "-b", "feat/change")
        self.write("app.py", "value = 2\n")
        git(self.repo, "commit", "-q", "-am", "feat: change value")

    def run_main(self, *args: str, cwd: Path | None = None) -> tuple[int, str, str]:
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = prepare_review.main(["--cwd", str(cwd or self.repo), *args])
        return code, stdout.getvalue(), stderr.getvalue()

    def prepare(self, *args: str, cwd: Path | None = None) -> tuple[dict, str]:
        """Run main() with --json and return the summary plus the packet text."""
        code, stdout, stderr = self.run_main(*args, "--json", cwd=cwd)
        self.assertEqual(code, 0, stderr)
        summary = json.loads(stdout)
        return summary, Path(summary["packet_path"]).read_text(encoding="utf-8")


class HelperTests(unittest.TestCase):
    def test_parse_ref_range(self) -> None:
        parse = prepare_review.parse_ref_range
        self.assertEqual(parse("main...feat"), prepare_review.RefRange("main", "feat", "..."))
        self.assertEqual(parse(" v1.2.0 .. main "), prepare_review.RefRange("v1.2.0", "main", ".."))
        for not_a_range in ("main", "", "main..", "...feat", "abc123^!"):
            self.assertIsNone(parse(not_a_range), not_a_range)

    def test_markdown_fence_outgrows_backticks_in_content(self) -> None:
        self.assertEqual(prepare_review.markdown_fence("plain", "diff"), "```diff\nplain\n```")
        fenced = prepare_review.markdown_fence("a\n````\nb", "text")
        self.assertTrue(fenced.startswith("`````text\n"))
        self.assertTrue(fenced.endswith("\n`````"))

    def test_strip_frontmatter(self) -> None:
        self.assertEqual(prepare_review.strip_frontmatter("---\ndescription: x\n---\nBody\n"), "Body")
        self.assertEqual(prepare_review.strip_frontmatter("Body only\n"), "Body only")
        self.assertEqual(prepare_review.strip_frontmatter("---\nunterminated\n"), "---\nunterminated")

    def test_sanitize_file_component(self) -> None:
        self.assertEqual(prepare_review.sanitize_file_component("feat/review core"), "feat-review-core")
        self.assertEqual(prepare_review.sanitize_file_component("///"), "detached")

    def test_truncation_keeps_whole_lines_within_both_limits(self) -> None:
        text = "\n".join(f"line {index}" for index in range(100))
        content, truncated, kept, total, _, _ = prepare_review.truncate_head_text(text, max_lines=10, max_bytes=10_000)
        self.assertTrue(truncated)
        self.assertEqual((kept, total), (10, 100))
        self.assertEqual(content.splitlines()[-1], "line 9")

        content, truncated, kept, _, out_bytes, _ = prepare_review.truncate_head_text(text, max_lines=1000, max_bytes=20)
        self.assertTrue(truncated)
        self.assertLessEqual(out_bytes, 20)
        self.assertEqual(content, "line 0\nline 1\nline 2")

        _, truncated, *_ = prepare_review.truncate_head_text(text, max_lines=1000, max_bytes=10_000)
        self.assertFalse(truncated)

    def test_truncation_notice_points_at_the_full_input(self) -> None:
        text = "\n".join(str(index) for index in range(50))
        result = prepare_review.apply_truncation_with_notice(text, "Diff", ".diff", max_lines=5, max_bytes=10_000)
        self.addCleanup(os.unlink, result.full_input_path)
        self.assertIn("Diff truncated: 5 of 50 lines", result.notice)
        self.assertIn(result.full_input_path, result.notice)
        self.assertEqual(Path(result.full_input_path).read_text(encoding="utf-8"), text)
        self.assertTrue(result.content.endswith(f"[{result.notice}]"))

        untouched = prepare_review.apply_truncation_with_notice(text, "Diff", ".diff", max_lines=500, max_bytes=10_000)
        self.assertEqual((untouched.content, untouched.notice, untouched.full_input_path), (text, None, None))


class RubricTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.extra = Path(tmp.name)

    def test_bundled_rubrics_load_sorted_with_labels(self) -> None:
        rubrics = prepare_review.load_rubrics(SKILL_DIR)
        self.assertEqual([rubric.id for rubric in rubrics], BUNDLED_RUBRIC_IDS)
        self.assertIn("review-correctness", BUNDLED_RUBRIC_IDS)
        by_id = {rubric.id: rubric for rubric in rubrics}
        self.assertEqual(by_id["review-test-quality"].label, "test quality")
        self.assertFalse(by_id["review-correctness"].body.startswith("---"))

    def test_extra_directory_adds_and_overrides(self) -> None:
        (self.extra / "review-charm.md").write_text("---\ndescription: x\n---\nCheck the charm.\n", encoding="utf-8")
        (self.extra / "review-style.md").write_text("Project style rules.\n", encoding="utf-8")
        (self.extra / "notes.md").write_text("Not a rubric.\n", encoding="utf-8")

        rubrics = {rubric.id: rubric for rubric in prepare_review.load_rubrics(SKILL_DIR, [self.extra])}

        self.assertEqual(sorted(rubrics), sorted([*BUNDLED_RUBRIC_IDS, "review-charm"]))
        self.assertEqual(rubrics["review-charm"].body, "Check the charm.")
        self.assertEqual(rubrics["review-style"].body, "Project style rules.")
        self.assertEqual(rubrics["review-style"].path, (self.extra / "review-style.md").resolve())

    def test_missing_or_empty_rubrics_are_errors(self) -> None:
        with self.assertRaisesRegex(prepare_review.ReviewError, "Rubric directory not found"):
            prepare_review.load_rubrics(SKILL_DIR, [self.extra / "missing"])
        (self.extra / "review-empty.md").write_text("---\ndescription: x\n---\n", encoding="utf-8")
        with self.assertRaisesRegex(prepare_review.ReviewError, "Rubric is empty"):
            prepare_review.load_rubrics(SKILL_DIR, [self.extra])

    def test_select_rubrics(self) -> None:
        rubrics = prepare_review.load_rubrics(SKILL_DIR)
        select = prepare_review.select_rubrics
        self.assertEqual(select(rubrics, None), rubrics)
        chosen = select(rubrics, " wiring , review-correctness,wiring ")
        self.assertEqual([rubric.id for rubric in chosen], ["review-correctness", "review-wiring"])
        with self.assertRaisesRegex(prepare_review.ReviewError, "Unknown rubric 'nope'"):
            select(rubrics, "correctness,nope")
        with self.assertRaisesRegex(prepare_review.ReviewError, "names no rubric"):
            select(rubrics, " , ")


class MainTests(RepoTestCase):
    def test_list_rubrics_needs_no_scope_or_repository(self) -> None:
        extra = self.repo / "rubrics"
        self.write("rubrics/review-charm.md", "Check the charm.\n")
        outside = self.repo.parent

        code, stdout, _ = self.run_main("--list-rubrics", "--json", "--rubric-dir", str(extra), cwd=outside)

        self.assertEqual(code, 0)
        listed = json.loads(stdout)
        self.assertEqual([entry["id"] for entry in listed], sorted([*BUNDLED_RUBRIC_IDS, "review-charm"]))
        charm = next(entry for entry in listed if entry["id"] == "review-charm")
        self.assertEqual(charm, {"id": "review-charm", "label": "charm", "path": str(extra / "review-charm.md")})

        code, stdout, _ = self.run_main("--list-rubrics", cwd=outside)
        self.assertEqual(code, 0)
        self.assertEqual([line.split("\t")[0] for line in stdout.splitlines()], BUNDLED_RUBRIC_IDS)

    def test_scope_is_required_without_list_rubrics(self) -> None:
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            prepare_review.main(["--cwd", str(self.repo)])

    def test_working_tree_includes_staged_unstaged_and_untracked(self) -> None:
        self.write("app.py", "value = 2\n")
        self.write("staged.py", "staged = True\n")
        git(self.repo, "add", "staged.py")
        self.write("untracked.py", "untracked = True\n")

        summary, packet = self.prepare("--scope", "working-tree")

        self.assertEqual(summary["scope"], "working-tree")
        self.assertEqual(summary["branch"], "main")
        self.assertEqual(summary["review_input_label"], "working tree")
        self.assertEqual(summary["review_input_title"], "Diff")
        self.assertEqual(summary["rubrics"], BUNDLED_RUBRIC_IDS)
        for expected in ("+value = 2", "+staged = True", "+untracked = True", "## Diff (working tree)"):
            self.assertIn(expected, packet)
        self.assertIn("All available rubrics are active", packet)
        self.assertIn("Review calibration:", packet)
        self.assertNotIn("## Commit log", packet)
        # The packet itself is written inside the repository but must not review itself.
        self.assertTrue(summary["review_output_display_path"].startswith(".agent/reviews/review-"))
        self.assertTrue(Path(summary["review_output_path"]).parent.is_dir())

    def test_clean_working_tree_is_an_error(self) -> None:
        code, _, stderr = self.run_main("--scope", "working-tree")
        self.assertEqual(code, 1)
        self.assertIn("No review input detected", stderr)

    def test_branch_scope_uses_merge_base_diff_and_commit_log(self) -> None:
        self.feature_branch()

        summary, packet = self.prepare("--scope", "branch", "--base", "main")

        self.assertEqual(summary["branch"], "feat/change")
        self.assertEqual(summary["review_input_label"], "main...feat/change")
        self.assertIn("## Diff (main...feat/change)", packet)
        self.assertIn("-value = 1\n+value = 2", packet)
        self.assertIn("## Commit log", packet)
        self.assertIn("feat: change value", packet)
        self.assertIn("This is a change review.", packet)
        self.assertTrue(summary["review_output_display_path"].endswith("-feat-change.md"))

    def test_text_that_is_not_utf8_is_reviewed_with_replacement_characters(self) -> None:
        self.write("legacy.txt", b"caf\xe9\n")
        git(self.repo, "add", ".")
        git(self.repo, "commit", "-q", "-m", "add legacy text")
        git(self.repo, "checkout", "-q", "-b", "feat/latin1")
        self.write("legacy.txt", b"caf\xe9 updated\n")
        git(self.repo, "commit", "-q", "-am", "update legacy text")

        _, packet = self.prepare("--scope", "branch", "--base", "main")
        self.assertIn("-caf\ufffd\n+caf\ufffd updated", packet)

        self.write("legacy.txt", b"caf\xe9 again\n")
        self.write("new.txt", b"na\xefve\n")
        _, packet = self.prepare("--scope", "working-tree")
        self.assertIn("+caf\ufffd again", packet)
        self.assertIn("+na\ufffdve", packet)

    def test_branch_scope_accepts_ranges_and_revision_expressions(self) -> None:
        self.feature_branch()
        sha = git(self.repo, "rev-parse", "--short", "HEAD").strip()

        summary, _ = self.prepare("--scope", "branch", "--range", "main..feat/change")
        self.assertEqual(summary["review_input_label"], "main..feat/change")

        summary, _ = self.prepare("--scope", "branch", "--base", "main...feat/change")
        self.assertEqual(summary["review_input_label"], "main...feat/change")

        summary, packet = self.prepare("--scope", "branch", "--base", f"{sha}^!")
        self.assertEqual(summary["review_input_label"], f"{sha}^!")
        self.assertIn("+value = 2", packet)
        self.assertIn("feat: change value", packet)

        summary, _ = self.prepare("--scope", "branch", "--base", "main", "--head", "feat/change", "--operator", "..")
        self.assertEqual(summary["review_input_label"], "main..feat/change")

    def test_branch_scope_rejects_unknown_refs_and_conflicting_flags(self) -> None:
        self.feature_branch()
        cases = {
            ("--base", "nope"): "not found: nope",
            ("--base", "main", "--head", "nope"): "Head ref not found: nope",
            ("--base", "main", "--range", "main..feat/change"): "not both",
            (): "requires --base or --range",
        }
        for args, message in cases.items():
            code, _, stderr = self.run_main("--scope", "branch", *args)
            self.assertEqual(code, 1, args)
            self.assertIn(message, stderr)

    def test_selected_rubrics_and_extra_rubric_dir(self) -> None:
        self.write("app.py", "value = 2\n")
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        Path(tmp.name, "review-charm.md").write_text("Check the charm relations.\n", encoding="utf-8")

        summary, packet = self.prepare(
            "--scope", "working-tree", "--rubric-dir", tmp.name, "--rubrics", "charm,review-wiring"
        )

        self.assertEqual(summary["rubrics"], ["review-charm", "review-wiring"])
        self.assertIn("Active rubrics: review-charm, review-wiring\n", packet)
        self.assertIn("Only the rubrics listed above are active", packet)
        self.assertIn("### charm\n\nCheck the charm relations.", packet)
        self.assertIn("### wiring\n", packet)
        self.assertNotIn("### correctness\n", packet)

        code, _, stderr = self.run_main("--scope", "working-tree", "--rubrics", "nope")
        self.assertEqual(code, 1)
        self.assertIn("Unknown rubric 'nope'", stderr)

    def test_output_paths_are_described_relative_to_the_working_directory(self) -> None:
        self.write("pkg/mod.py", "x = 1\n")
        subdir = self.repo / "pkg"

        summary, packet = self.prepare("--scope", "working-tree", "--review-dir", ".pi/reviews", cwd=subdir)
        display = summary["review_output_display_path"]
        self.assertTrue(display.startswith("../.pi/reviews/review-"), display)
        self.assertEqual((subdir / display).resolve(), Path(summary["review_output_path"]))
        self.assertTrue((self.repo / ".pi" / "reviews").is_dir())
        self.assertIn(f"Review report target: `{display}`", packet)
        self.assertIn(f"Write the full review as Markdown to `{display}`", packet)

        target = self.repo.parent / "elsewhere" / "report.md"
        packet_path = self.repo.parent / "elsewhere" / "packet.md"
        summary, _ = self.prepare(
            "--scope", "working-tree", "--review-output", str(target), "--packet-path", str(packet_path)
        )
        self.assertEqual(summary["review_output_display_path"], target.as_posix())
        self.assertEqual(summary["packet_path"], str(packet_path))

        summary, _ = self.prepare("--scope", "working-tree", "--review-output", "out/report.md")
        self.assertEqual(summary["review_output_display_path"], "out/report.md")
        self.assertEqual(summary["review_output_path"], str(self.repo / "out" / "report.md"))

    def test_repository_scope_snapshots_text_files_and_skips_ignored_and_binary(self) -> None:
        self.write(".gitignore", "ignored.txt\n.agent/\n")
        self.write("ignored.txt", "SECRET-IGNORED\n")
        self.write("blob.bin", b"\x00\x01binary")
        self.write("notes/untracked.md", "untracked note\n")

        summary, packet = self.prepare("--scope", "repository")

        self.assertEqual(summary["review_input_label"], "repository snapshot")
        self.assertEqual(summary["review_input_title"], "Codebase")
        self.assertIn("## Codebase (repository snapshot)", packet)
        self.assertIn("--- FILE: app.py ---\nvalue = 1", packet)
        self.assertIn("--- FILE: notes/untracked.md ---\nuntracked note", packet)
        self.assertNotIn("SECRET-IGNORED", packet)
        self.assertNotIn("--- FILE: blob.bin ---", packet)
        self.assertIn("- Skipped binary files: 1", packet)
        self.assertIn("This is a complete-codebase review.", packet)

    def test_large_input_is_truncated_with_a_notice_before_the_input(self) -> None:
        self.write("big.txt", "".join(f"row {index}\n" for index in range(500)))

        _, packet = self.prepare("--scope", "working-tree", "--max-lines", "40")

        self.assertIn("## Truncation notice", packet)
        notice_line = next(line for line in packet.splitlines() if line.startswith("Diff truncated: 40 of "))
        full_input = Path(notice_line.rsplit("saved to: ", 1)[1])
        self.addCleanup(full_input.unlink)
        self.assertIn("+row 499", full_input.read_text(encoding="utf-8"))
        self.assertNotIn("+row 499", packet)
        self.assertLess(packet.index("## Truncation notice"), packet.index("## Diff (working tree)"))

    def test_outside_a_repository_is_an_error(self) -> None:
        code, _, stderr = self.run_main("--scope", "working-tree", cwd=self.repo.parent)
        self.assertEqual(code, 1)
        self.assertIn("prepare_review.py: error:", stderr)

    def test_pull_request_scope_uses_gh(self) -> None:
        real_run = prepare_review.run
        pr = {
            "number": 42,
            "title": "Fix the thing",
            "author": {"login": "octo"},
            "headRefName": "fix/thing",
            "baseRefName": "main",
            "url": "https://github.com/org/repo/pull/42",
            "body": "Fixes ```fenced``` things.",
            "state": "OPEN",
        }
        gh_calls: list[list[str]] = []

        def fake_run(args, cwd, allowed_codes=(0,)):
            cmd = [str(arg) for arg in args]
            if cmd[0] != "gh":
                return real_run(args, cwd, allowed_codes)
            gh_calls.append(cmd[1:])
            if cmd[1:3] == ["auth", "status"]:
                stdout = ""
            elif cmd[1:3] == ["pr", "diff"]:
                stdout = "diff --git a/x b/x\n+fixed\n"
            elif cmd[-1] == "commits":
                stdout = json.dumps({"commits": [{"oid": "abcdef1234567", "messageHeadline": "fix: thing"}]})
            else:
                stdout = json.dumps(pr)
            return prepare_review.CommandResult(cmd, 0, stdout, "")

        with mock.patch.object(prepare_review, "run", fake_run):
            summary, packet = self.prepare("--scope", "pull-request", "--pr", "42")

        self.assertEqual(summary["review_input_label"], "PR #42 (fix/thing → main)")
        self.assertIn(["pr", "diff", "42", "--color", "never"], gh_calls)
        self.assertIn("## Pull request context", packet)
        self.assertIn("Pull Request: #42 — Fix the thing\nAuthor: octo", packet)
        self.assertIn("````text\n", packet)  # the fence outgrows the backticks in the PR body
        self.assertIn("abcdef1 fix: thing", packet)
        self.assertIn("+fixed", packet)

        code, _, stderr = self.run_main("--scope", "pull-request")
        self.assertEqual(code, 1)
        self.assertIn("requires --pr", stderr)


if __name__ == "__main__":
    unittest.main()
