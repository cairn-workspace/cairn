"""Harvest real Set 3 (multi-part) and Set 4 (single-file) benchmark tasks from Cairn git history."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Literal

SetName = Literal["set1_terminal_bench", "set2_swe_bench", "set3_multi_part", "set4_single_file"]

_TEST_PATTERNS = (
    re.compile(r"(^|/)(tests?|__tests__|spec|specs)/"),
    re.compile(r"\.(test|spec|e2e)\.[a-z0-9]+$", re.IGNORECASE),
    re.compile(r"(^|/)test_[^/]+\.py$"),
    re.compile(r"_test\.(py|go|rs)$"),
)

_IGNORED_PREFIXES = (".git/", ".github/", "docs/", "eval/orchestration-bench/")
_IGNORED_FILENAMES = frozenset(
    {
        "pnpm-lock.yaml",
        "package-lock.json",
        "yarn.lock",
        "uv.lock",
        "Cargo.lock",
        "CHANGELOG.md",
        "README.md",
    }
)
_IGNORED_EXTENSIONS = frozenset({".md", ".snap", ".png", ".jpg", ".svg", ".ico", ".lock"})


@dataclass(slots=True)
class TaskManifest:
    """Single harvested Cairn benchmark task."""

    id: str
    set: SetName
    fix_commit: str
    parent_commit: str
    subject: str
    product_files: list[str]
    test_files: list[str]
    areas: list[str]
    prompt: str
    verify_cmd: str
    setup_cmd: str = ""
    harbor_dataset: str = ""
    harbor_task_name: str = ""
    difficulty: str = "medium"
    category: str = ""

    def to_dict(self) -> dict[str, object]:
        return asdict(self)


def is_test_file(path: str) -> bool:
    return any(p.search(path) for p in _TEST_PATTERNS)


def is_ignored_file(path: str) -> bool:
    if path.startswith(_IGNORED_PREFIXES):
        return True
    p = Path(path)
    if p.name in _IGNORED_FILENAMES:
        return True
    if p.suffix.lower() in _IGNORED_EXTENSIONS:
        return True
    return False


def classify_area(path: str) -> str:
    """Map a repository-relative path to its Cairn package/app area."""
    parts = Path(path).parts
    if len(parts) >= 2 and parts[0] in ("packages", "apps", "services", "eval", "crates"):
        return f"{parts[0]}/{parts[1]}"
    return parts[0] if len(parts) >= 2 else "root"


def build_verify_cmd(test_files: list[str]) -> str:
    """Infer a targeted verification command from the commit's test files."""
    py_tests = [f for f in test_files if f.endswith(".py")]
    js_tests = [f for f in test_files if f.endswith((".ts", ".tsx", ".js", ".jsx", ".mjs"))]
    go_tests = [f for f in test_files if f.endswith("_test.go")]

    if js_tests and not py_tests:
        joined = " ".join(js_tests)
        return f"pnpm vitest run {joined}"
    if py_tests and not js_tests:
        joined = " ".join(py_tests)
        return f"pytest -q {joined}"
    if go_tests and not js_tests and not py_tests:
        pkgs = sorted({f"./{Path(f).parent}" for f in go_tests})
        return f"go test {' '.join(pkgs)}"

    cmds: list[str] = []
    if js_tests:
        cmds.append(f"pnpm vitest run {' '.join(js_tests)}")
    if py_tests:
        cmds.append(f"pytest -q {' '.join(py_tests)}")
    if go_tests:
        pkgs = sorted({f"./{Path(f).parent}" for f in go_tests})
        cmds.append(f"go test {' '.join(pkgs)}")
    return " && ".join(cmds) if cmds else "pnpm test"


def build_prompt(
    subject: str,
    body: str,
    areas: list[str],
    verify_cmd: str,
    set_name: SetName,
) -> str:
    """Construct a clean benchmark instruction without leaking the fix diff."""
    scope_hint = (
        f"Changes span multiple areas: {', '.join(areas)}."
        if set_name == "set3_multi_part"
        else f"Focus on the tightly coupled area: {', '.join(areas)}."
    )
    cleaned_body = "\n".join(
        line
        for line in body.strip().splitlines()
        if not line.lower().startswith(("signed-off-by:", "co-authored-by:"))
    ).strip()
    details = f"\n\nContext:\n{cleaned_body}" if cleaned_body else ""
    return (
        f"Implement the following change in the Cairn repository:\n\n"
        f"Goal: {subject}{details}\n\n"
        f"{scope_hint}\n"
        f"Update or add tests as needed and verify your solution passes:\n"
        f"  {verify_cmd}"
    )


def _git(repo: Path, args: list[str]) -> str:
    res = subprocess.run(
        ["git", "-C", str(repo), *args],
        check=True,
        capture_output=True,
        text=True,
    )
    return res.stdout


def harvest_repo(
    repo: Path,
    *,
    max_commits: int = 1000,
    max_multi_part: int = 40,
    max_single_file: int = 15,
) -> tuple[list[TaskManifest], list[TaskManifest]]:
    """Scan local git history (`git log --no-merges`) and harvest Set 3 & Set 4 manifests."""
    raw = _git(
        repo,
        [
            "log",
            "--no-merges",
            f"-n{max_commits}",
            "--format=__COMMIT__%n%H%n%P%n%s%n%b%n__FILES__",
            "--name-only",
        ],
    )

    multi_part: list[TaskManifest] = []
    single_file: list[TaskManifest] = []

    for block in raw.split("__COMMIT__\n"):
        block = block.strip()
        if not block or "__FILES__" not in block:
            continue
        header_part, files_part = block.split("__FILES__", 1)
        lines = header_part.splitlines()
        if len(lines) < 3:
            continue
        fix_commit = lines[0].strip()
        parents = lines[1].strip().split()
        if not parents:
            continue
        parent_commit = parents[0]
        subject = lines[2].strip()
        body = "\n".join(lines[3:]).strip()

        if subject.lower().startswith(("revert ", "chore(release)", "wip")):
            continue

        changed = [f.strip() for f in files_part.splitlines() if f.strip()]
        product_files = sorted(
            f for f in changed if not is_test_file(f) and not is_ignored_file(f)
        )
        test_files = sorted(f for f in changed if is_test_file(f))
        if not product_files or not test_files:
            continue

        areas = sorted({classify_area(f) for f in product_files})
        verify_cmd = build_verify_cmd(test_files)

        if len(areas) >= 2 and len(multi_part) < max_multi_part:
            idx = len(multi_part) + 1
            multi_part.append(
                TaskManifest(
                    id=f"cairn-multi-{idx:03d}-{fix_commit[:8]}",
                    set="set3_multi_part",
                    fix_commit=fix_commit,
                    parent_commit=parent_commit,
                    subject=subject,
                    product_files=product_files,
                    test_files=test_files,
                    areas=areas,
                    prompt=build_prompt(subject, body, areas, verify_cmd, "set3_multi_part"),
                    verify_cmd=verify_cmd,
                )
            )
        elif len(product_files) == 1 and len(test_files) == 1 and len(single_file) < max_single_file:
            idx = len(single_file) + 1
            single_file.append(
                TaskManifest(
                    id=f"cairn-single-{idx:03d}-{fix_commit[:8]}",
                    set="set4_single_file",
                    fix_commit=fix_commit,
                    parent_commit=parent_commit,
                    subject=subject,
                    product_files=product_files,
                    test_files=test_files,
                    areas=areas,
                    prompt=build_prompt(subject, body, areas, verify_cmd, "set4_single_file"),
                    verify_cmd=verify_cmd,
                )
            )

        if len(multi_part) >= max_multi_part and len(single_file) >= max_single_file:
            break

    return multi_part, single_file


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Harvest Cairn benchmark tasks from git history.")
    parser.add_argument("--repo", type=Path, default=Path("."), help="Path to local Cairn git repo")
    parser.add_argument("--out-dir", type=Path, default=Path("tasks"), help="Output directory for manifests")
    parser.add_argument("--max-commits", type=int, default=1200)
    parser.add_argument("--max-multi-part", type=int, default=30)
    parser.add_argument("--max-single-file", type=int, default=10)
    args = parser.parse_args(argv)

    multi_part, single_file = harvest_repo(
        args.repo,
        max_commits=args.max_commits,
        max_multi_part=args.max_multi_part,
        max_single_file=args.max_single_file,
    )
    args.out_dir.mkdir(parents=True, exist_ok=True)
    multi_path = args.out_dir / "multi_part.json"
    single_path = args.out_dir / "single_file.json"
    multi_path.write_text(
        json.dumps([t.to_dict() for t in multi_part], indent=2) + "\n", encoding="utf-8"
    )
    single_path.write_text(
        json.dumps([t.to_dict() for t in single_file], indent=2) + "\n", encoding="utf-8"
    )
    print(
        json.dumps(
            {
                "set3_multi_part": len(multi_part),
                "set4_single_file": len(single_file),
                "multi_part_path": str(multi_path),
                "single_file_path": str(single_path),
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
