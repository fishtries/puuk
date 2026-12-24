#!/usr/bin/env python3
"""Verify internal Markdown links, design code-map paths, and active skills index."""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

LINK_RE = re.compile(r"\[[^\]]*\]\(([^)#\s]+)(?:#[^)]*)?\)")
BACKTICK_RE = re.compile(r"`([^`]+)`")

EXPLICIT_MD_FILES = [
    "AGENTS.md",
    "brain/AGENTS.md",
    "tg_music_bot/AGENTS.md",
    "app/ios/puuk-ios/AGENTS.md",
    "app/web/AGENTS.md",
    ".agents/skills/INDEX.md",
    ".agents/skills/puuk-design/SKILL.md",
    ".agents/skills-archive/README.md",
]

CODE_MAPS = [
    (Path("docs/design/ios.md"), Path("app/ios/puuk-ios")),
    (Path("docs/design/web.md"), Path("app/web/src")),
]


def iter_markdown_files() -> list[Path]:
    files = [ROOT / rel for rel in EXPLICIT_MD_FILES if (ROOT / rel).exists()]
    docs_dir = ROOT / "docs"
    if docs_dir.exists():
        for path in sorted(docs_dir.rglob("*.md")):
            if path not in files:
                files.append(path)
    return files


def check_links(files: list[Path]) -> list[str]:
    errors: list[str] = []
    for path in files:
        text = path.read_text(encoding="utf-8", errors="ignore")
        for lineno, line in enumerate(text.splitlines(), start=1):
            for match in LINK_RE.finditer(line):
                target = match.group(1).strip()
                if target.startswith(("http://", "https://", "mailto:", "file://", "#")):
                    continue
                resolved = (path.parent / target).resolve()
                if not resolved.exists():
                    rel = path.relative_to(ROOT)
                    errors.append(f"BROKEN LINK: {rel}:{lineno} -> {target}")
    return errors


def check_code_maps() -> list[str]:
    errors: list[str] = []
    for doc_rel, base_rel in CODE_MAPS:
        doc_path = ROOT / doc_rel
        if not doc_path.exists():
            continue
        lines = doc_path.read_text(encoding="utf-8", errors="ignore").splitlines()
        in_table = False
        for lineno, line in enumerate(lines, start=1):
            if line.strip().startswith("## Карта кода"):
                in_table = True
                continue
            if in_table and line.startswith("## "):
                break
            if not in_table or not line.lstrip().startswith("|"):
                continue
            cols = [c.strip() for c in line.strip().strip("|").split("|")]
            if len(cols) < 2 or cols[0].startswith("---") or cols[1] == "Где смотреть":
                continue
            last_dir = ""
            for token in BACKTICK_RE.findall(cols[1]):
                token = token.strip()
                if "/" not in token and not token.endswith((".js", ".ts", ".tsx", ".css")):
                    continue
                candidate = token if "/" in token else (f"{last_dir}/{token}" if last_dir else token)
                if "/" in token:
                    last_dir = os.path.dirname(token.rstrip("/"))
                if not (ROOT / base_rel / candidate).exists():
                    errors.append(
                        f"MISSING CODE MAP PATH: {doc_rel}:{lineno} -> {base_rel}/{candidate}"
                    )
    return errors


def check_skills_index() -> list[str]:
    errors: list[str] = []
    skills_dir = ROOT / ".agents/skills"
    index_path = skills_dir / "INDEX.md"
    if not index_path.exists():
        return ["MISSING: .agents/skills/INDEX.md"]
    index_text = index_path.read_text(encoding="utf-8", errors="ignore")
    actual_skills = sorted(
        p.name for p in skills_dir.iterdir() if p.is_dir() and (p / "SKILL.md").exists()
    )
    for skill in actual_skills:
        if f"`{skill}`" not in index_text and f"### {skill}" not in index_text:
            errors.append(f"UNLISTED SKILL IN INDEX: .agents/skills/{skill}")
    return errors


def main() -> int:
    md_files = iter_markdown_files()
    errors = [
        *check_links(md_files),
        *check_code_maps(),
        *check_skills_index(),
    ]
    print(f"Checked {len(md_files)} markdown files, {len(CODE_MAPS)} code maps, and skills index.")
    if errors:
        print(f"Found {len(errors)} issue(s):")
        for err in errors:
            print(f"  - {err}")
        return 1
    print("OK: 0 issues.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
