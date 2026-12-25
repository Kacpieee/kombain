#!/usr/bin/env python3
"""Interaktywny generator/aktualizator plików .env na podstawie .env.example (stdlib Python 3).

Użycie:
  Linux/macOS: python3 scripts/setup_env.py [--file .env] [--update KLUCZ ...]
  Windows:     py scripts/setup_env.py [--file .env] [--update KLUCZ ...]
"""

from __future__ import annotations

import argparse
import fnmatch
import getpass
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
KEY_LINE_RE = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$")
VALID_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
SAFE_BARE_VALUE_RE = re.compile(r"^[A-Za-z0-9_./:@+-]+$")


def parse_example(path: Path) -> list[tuple[str, list[str]]]:
    entries: list[tuple[str, list[str]]] = []
    seen: set[str] = set()
    comments: list[str] = []

    for raw_line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        stripped = raw_line.strip()
        if not stripped:
            comments = []
            continue
        if stripped.startswith("#"):
            comments.append(stripped)
            continue
        match = KEY_LINE_RE.match(raw_line)
        if match:
            key = match.group(1)
            if key not in seen:
                entries.append((key, comments))
                seen.add(key)
            comments = []
        else:
            comments = []
    return entries


UNESCAPE_MAP = {"n": "\n", "r": "\r", '"': '"', "$": "$", "`": "`", "\\": "\\"}


def unquote_value(raw: str) -> str:
    val = raw.strip()
    if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
        inner = val[1:-1]
        if val[0] == '"':
            inner = re.sub(r'\\([nr"$`\\])', lambda m: UNESCAPE_MAP[m.group(1)], inner)
        return inner
    return val


def format_env_value(value: str) -> str:
    if value and SAFE_BARE_VALUE_RE.match(value):
        return value
    escaped = (
        value.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("$", "\\$")
        .replace("`", "\\`")
        .replace("\r", "\\r")
        .replace("\n", "\\n")
    )
    return f'"{escaped}"'


def parse_existing_env(path: Path) -> tuple[list[str], dict[str, tuple[int, str]]]:
    if not path.is_file():
        return [], {}
    lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    existing: dict[str, tuple[int, str]] = {}
    for idx, line in enumerate(lines):
        if line.lstrip().startswith("#"):
            continue
        match = KEY_LINE_RE.match(line)
        if match:
            key = match.group(1)
            existing[key] = (idx, unquote_value(match.group(2)))
    return lines, existing


def is_in_git_repo(root: Path) -> bool:
    if not (root / ".git").exists():
        return False
    proc = subprocess.run(
        ["git", "rev-parse", "--is-inside-work-tree"],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.returncode == 0 and proc.stdout.strip() == "true"


def check_target_ignored(root: Path, target: Path) -> str | None:
    try:
        rel_str = target.relative_to(root).as_posix()
    except ValueError:
        # Target outside repository root cannot be committed to this repo.
        return None

    if is_in_git_repo(root):
        tracked = subprocess.run(
            ["git", "ls-files", "--error-unmatch", "--", rel_str],
            cwd=root,
            capture_output=True,
            text=True,
            check=False,
        )
        if tracked.returncode == 0:
            return (
                f"Plik '{rel_str}' jest już śledzony w Git! "
                f"Usuń go z indeksu (`git rm --cached {rel_str}`) i dodaj do .gitignore przed zapisaniem sekretów."
            )

        ignored = subprocess.run(
            ["git", "check-ignore", "-q", "--", rel_str],
            cwd=root,
            capture_output=True,
            text=True,
            check=False,
        )
        if ignored.returncode != 0:
            return (
                f"Plik '{rel_str}' NIE jest ignorowany przez .gitignore. "
                f"Dodaj '{rel_str}' (lub wzorzec `.env*`) do .gitignore przed uruchomieniem tego skryptu."
            )
        return None

    gitignore = root / ".gitignore"
    if not gitignore.is_file():
        return f"Brak pliku .gitignore w {root} — utwórz .gitignore z wpisem '{rel_str}' przed zapisaniem sekretów."

    name = target.name
    matched = False
    for raw in gitignore.read_text(encoding="utf-8", errors="replace").splitlines():
        pat = raw.strip()
        if not pat or pat.startswith("#"):
            continue
        if pat.startswith("!"):
            neg = pat[1:].lstrip("/")
            if fnmatch.fnmatch(name, neg) or fnmatch.fnmatch(rel_str, neg):
                matched = False
            continue
        norm_pat = pat.lstrip("/")
        if fnmatch.fnmatch(name, norm_pat) or fnmatch.fnmatch(rel_str, norm_pat):
            matched = True
    if not matched:
        return f"Plik '{rel_str}' nie pasuje do żadnej reguły w .gitignore — dopisz go przed zapisaniem sekretów."
    return None


def write_env_secure(path: Path, lines: list[str]) -> None:
    content = ("\n".join(lines) + "\n") if lines else ""
    path.parent.mkdir(parents=True, exist_ok=True)
    if os.name == "posix":
        flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
        fd = os.open(path, flags, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
                handle.write(content)
        finally:
            os.chmod(path, 0o600)
    else:
        path.write_text(content, encoding="utf-8", newline="\n")


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Bezpiecznie uzupełnia plik .env na podstawie .env.example (bez edycji ręcznej i bez sekretów w czacie)."
    )
    parser.add_argument(
        "--file",
        dest="env_file",
        default=".env",
        help="Ścieżka do docelowego pliku .env (domyślnie: .env, np. .env.prod).",
    )
    parser.add_argument(
        "--example",
        default=".env.example",
        help="Ścieżka do szablonu zmiennych (domyślnie: .env.example).",
    )
    parser.add_argument(
        "--update",
        action="append",
        default=[],
        metavar="NAZWA_KLUCZA",
        help="Wymuś nadpisanie konkretnego istniejącego klucza (można podać wielokrotnie).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)

    example_path = Path(args.example)
    if not example_path.is_absolute():
        example_path = (ROOT / example_path).resolve()

    target_path = Path(args.env_file)
    if not target_path.is_absolute():
        target_path = (ROOT / target_path).resolve()

    if not example_path.is_file():
        print(f"[ERROR] Brak pliku szablonu: {example_path}", file=sys.stderr)
        return 1

    for key in args.update:
        if not VALID_KEY_RE.match(key):
            print(f"[ERROR] Niepoprawna nazwa klucza dla --update: '{key}'", file=sys.stderr)
            return 2

    ignore_error = check_target_ignored(ROOT, target_path)
    if ignore_error:
        print(f"[ERROR] {ignore_error}", file=sys.stderr)
        return 1

    example_entries = parse_example(example_path)
    example_map = dict(example_entries)
    lines, existing = parse_existing_env(target_path)

    update_set = set(args.update)
    keys_to_prompt: list[tuple[str, list[str], bool]] = []

    for key, comments in example_entries:
        is_set = key in existing and existing[key][1] != ""
        if key in update_set:
            keys_to_prompt.append((key, comments, True))
        elif not is_set:
            keys_to_prompt.append((key, comments, False))

    for key in args.update:
        if key not in example_map:
            print(f"[WARN] Klucz '{key}' nie występuje w {example_path.name} — aktualizuję mimo to.")
            keys_to_prompt.append((key, [], True))

    if not keys_to_prompt:
        if target_path.is_file() and os.name == "posix":
            os.chmod(target_path, 0o600)
        print(f"[OK] Wszystkie klucze z {example_path.name} są już ustawione w {target_path.name}.")
        return 0

    print(f"=== setup_env.py -> {target_path.name} (klucze do uzupełnienia: {len(keys_to_prompt)}) ===")
    changed = 0

    try:
        for key, comments, is_update in keys_to_prompt:
            print()
            for comment in comments:
                print(comment)
            action = "nowa wartość, Enter = zachowaj obecną" if is_update else "Enter = pomiń"
            value = getpass.getpass(f"{key} ({action}): ")
            if value == "":
                print(f"[SKIP] {key}")
                continue

            formatted = f"{key}={format_env_value(value)}"
            if key in existing:
                idx, _ = existing[key]
                lines[idx] = formatted
            else:
                lines.append(formatted)
                existing[key] = (len(lines) - 1, value)
            changed += 1
            print(f"[SET]  {key}")
    except (KeyboardInterrupt, EOFError):
        print("\n[ABORT] Przerwano — plik nie został zapisany.", file=sys.stderr)
        return 130

    if changed == 0:
        print(f"\n[OK] Brak zmian w {target_path.name}.")
        return 0

    write_env_secure(target_path, lines)
    perms_note = " (chmod 600)" if os.name == "posix" else ""
    print(f"\n[OK] Zapisano {changed} klucz(y) do {target_path.name}{perms_note}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
