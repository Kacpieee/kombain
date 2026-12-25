#!/usr/bin/env python3
# verify-version: 2.1
"""Uniwersalna bramka weryfikacji projektu kombain.pl (Linux/Windows, stdlib Python 3).

Uruchomienie:
  Linux/macOS: python3 scripts/verify.py [--compact] [--tail N] [--b0-only]
  Windows:     py scripts/verify.py [--compact] [--tail N] [--b0-only]
"""

from __future__ import annotations

import argparse
import fnmatch
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# --- KONFIGURACJA PROJEKTU kombain.pl ---
PROJECT_CHECKS: list[tuple[str, list[str]]] = [
    ("tsc", ["npx", "tsc", "--noEmit"]),
    ("vitest", ["npx", "vitest", "run"]),
    ("astro-build", ["npm", "run", "build", "--workspace", "@kombain/web"]),
]

# Dodatkowe wzorce plików zakazanych w git (oprócz listy bazowej sekretów):
EXTRA_FORBIDDEN_PATTERNS: list[str] = [
    "deploy/worker.env",
    "deploy/worker.env.*",
    "deploy/*.local.yml",
    "docs/vps-inventory.md",
]

# Maksymalna zalecana długość docs/STATUS.md (ostrzeżenie, nie blokuje):
STATUS_MAX_LINES = 120

# Domyślny limit ostatnich linii per nieudany check w trybie --compact:
COMPACT_TAIL_LINES = 30
# ---------------------------------------------------------------

REQUIRED_FILES = [
    "AGENTS.md",
    "docs/project.md",
    "docs/STATUS.md",
    "docs/plans.md",
    ".agents/roles/coder.md",
    ".agents/roles/reviewer.md",
    ".agents/roles/shaper.md",
]

BASE_FORBIDDEN_PATTERNS = [
    ".env",
    ".env.*",
    "*.pem",
    "*.key",
    "*.p12",
    "*.jks",
    "*.keystore",
    "service-account*.json",
    "google-services.json",
    "GoogleService-Info.plist",
    "local.properties",
    "*.sqlite",
    "*.sqlite3",
]

ALLOWED_ENV_NAMES = {".env.example", ".env.sample", ".env.template"}
PLACEHOLDER_RE = re.compile(r"\{\{[A-Z0-9_]+\}\}")

SECRET_SCOPE_PREFIXES = ("packages/", "apps/", "deploy/")
SECRET_LINE_RE = re.compile(
    r"GEMINI_API_KEY=.+"
    r"|SCRAPINGANT_API_KEY=.+"
    r"|DEEPSEEK_API_KEY=.+"
    r"|FAL_API_KEY=.+"
    r"|DIRECTUS_PUBLIC_READ_TOKEN=.+"
    r"|TELEGRAM_BOT_TOKEN=.+"
    r"|R2_SECRET_ACCESS_KEY=.+"
    r"|COMPLETION_WEBHOOK_SECRET=.+"
    r"|COMPLETION_WEBHOOK_BEARER_TOKEN=.+"
    r"|BEGIN [A-Z ]*PRIVATE KEY"
    r"|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.",
    re.IGNORECASE,
)
SECRET_PLACEHOLDER_RE = re.compile(
    r"=\s*(\$\{[A-Z0-9_:-]+\}|CHANGE_ME\b|<[^>]+>|\*\*\*)\s*$"
)


def check_harness_files() -> tuple[list[str], list[str]]:
    errors: list[str] = []
    warnings: list[str] = []

    for rel in REQUIRED_FILES:
        path = ROOT / rel
        if not path.is_file():
            errors.append(f"Brak wymaganego pliku harnessu: {rel}")

    for rel in ("docs/project.md", "docs/STATUS.md", "docs/plans.md"):
        path = ROOT / rel
        if path.is_file():
            text = path.read_text(encoding="utf-8", errors="replace")
            found = sorted(set(PLACEHOLDER_RE.findall(text)))
            if found:
                errors.append(f"Nierozwiązane placeholdery w {rel}: {', '.join(found)}")

    status_path = ROOT / "docs/STATUS.md"
    if status_path.is_file():
        line_count = len(status_path.read_text(encoding="utf-8", errors="replace").splitlines())
        if line_count > STATUS_MAX_LINES:
            warnings.append(
                f"docs/STATUS.md ma {line_count} linii (limit zalecany: {STATUS_MAX_LINES}) — skompaktuj snapshot."
            )

    return errors, warnings


def is_forbidden_path(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/").strip()
    name = Path(norm).name
    if name in ALLOWED_ENV_NAMES:
        return False
    patterns = BASE_FORBIDDEN_PATTERNS + EXTRA_FORBIDDEN_PATTERNS
    return any(fnmatch.fnmatch(name, pat) or fnmatch.fnmatch(norm, pat) for pat in patterns)


def get_git_branch() -> str | None:
    if not (ROOT / ".git").exists():
        return None
    proc = subprocess.run(
        ["git", "branch", "--show-current"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode == 0 and proc.stdout.strip():
        return proc.stdout.strip()
    head = subprocess.run(
        ["git", "rev-parse", "--short", "HEAD"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    if head.returncode == 0 and head.stdout.strip():
        return f"detached@{head.stdout.strip()}"
    return "unborn"


def check_branch_hygiene() -> list[str]:
    warnings: list[str] = []
    head = subprocess.run(
        ["git", "rev-parse", "--verify", "HEAD"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    if head.returncode != 0:
        return warnings

    base_branch: str | None = None
    for candidate in ("main", "master"):
        ref = subprocess.run(
            ["git", "show-ref", "--verify", "--quiet", f"refs/heads/{candidate}"],
            cwd=ROOT,
            check=False,
        )
        if ref.returncode == 0:
            base_branch = candidate
            break
    if not base_branch:
        return warnings

    proc = subprocess.run(
        ["git", "branch", "--no-merged", base_branch, "--format=%(refname:short)"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        return warnings

    unmerged = [b.strip() for b in proc.stdout.splitlines() if b.strip() and b.strip() != base_branch]
    if len(unmerged) > 1:
        warnings.append(
            f"Nie-zmergowane branche lokalne względem {base_branch} ({len(unmerged)}): "
            f"{', '.join(unmerged)} — rozważ porządek lub merge."
        )
    return warnings


def check_git_hygiene() -> tuple[list[str], list[str]]:
    errors: list[str] = []
    warnings: list[str] = []

    if not (ROOT / ".git").exists():
        warnings.append("Brak repozytorium .git — pominięto kontrolę git status.")
        return errors, warnings

    proc = subprocess.run(
        ["git", "status", "--porcelain"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        warnings.append(f"Nie udało się uruchomić git status: {proc.stderr.strip()}")
        return errors, warnings

    for raw_line in proc.stdout.splitlines():
        if len(raw_line) < 4:
            continue
        path_part = raw_line[3:].strip()
        if " -> " in path_part:
            path_part = path_part.split(" -> ", 1)[1].strip()
        path_part = path_part.strip('"')
        if is_forbidden_path(path_part):
            errors.append(f"Zakazany plik w git status: {path_part}")

    warnings.extend(check_branch_hygiene())
    return errors, warnings


def _is_secret_candidate_line(line: str) -> bool:
    stripped = line.lstrip()
    if stripped.startswith("#"):
        return False
    if SECRET_PLACEHOLDER_RE.search(line):
        return False
    return bool(SECRET_LINE_RE.search(line))


def _in_secret_scan_scope(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/")
    if not norm.startswith(SECRET_SCOPE_PREFIXES):
        return False
    if norm.endswith(".md") or norm.endswith(".test.ts"):
        return False
    return True


def check_secrets_in_diff() -> tuple[bool, list[str]]:
    """Skan sekretów w diffie i nowych plikach bez mutacji indeksu (bez git add -N)."""
    findings: list[str] = []
    if not (ROOT / ".git").exists():
        return True, findings

    diff_proc = subprocess.run(
        [
            "git",
            "diff",
            "HEAD",
            "--",
            "packages/",
            "apps/",
            "deploy/",
            ":!*.md",
            ":!*.test.ts",
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if diff_proc.returncode == 0:
        current_file = "<diff>"
        for line in diff_proc.stdout.splitlines():
            if line.startswith("+++ b/"):
                current_file = line[6:]
                continue
            if line.startswith("+") and not line.startswith("+++"):
                content = line[1:]
                if _is_secret_candidate_line(content):
                    findings.append(f"{current_file}: {content[:120]}")

    untracked_proc = subprocess.run(
        ["git", "ls-files", "--others", "--exclude-standard", "--", "packages/", "apps/", "deploy/"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if untracked_proc.returncode == 0:
        for rel in untracked_proc.stdout.splitlines():
            rel = rel.strip()
            if not rel or not _in_secret_scan_scope(rel):
                continue
            path = ROOT / rel
            if not path.is_file():
                continue
            try:
                text = path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            for idx, content in enumerate(text.splitlines(), start=1):
                if _is_secret_candidate_line(content):
                    findings.append(f"{rel}:{idx}: {content[:120]}")

    return len(findings) == 0, findings[:10]


def check_prompts_lint() -> tuple[bool, list[str]]:
    """Lint promptów: brak placeholderów WPISZ oraz brak referencji PocketBase."""
    findings: list[str] = []
    prompt_files: list[Path] = []
    prompts_ts = ROOT / "apps/worker/src/prompts.ts"
    if prompts_ts.is_file():
        prompt_files.append(prompts_ts)
    prompts_dir = ROOT / "apps/worker/src/prompts"
    if prompts_dir.is_dir():
        prompt_files.extend(sorted(prompts_dir.glob("*.md")))

    for path in prompt_files:
        rel = path.relative_to(ROOT).as_posix()
        for idx, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), start=1):
            if "WPISZ" in line:
                findings.append(f"placeholder WPISZ w {rel}:{idx}: {line.strip()[:100]}")

    worker_src = ROOT / "apps/worker/src"
    if worker_src.is_dir():
        for path in sorted(worker_src.rglob("*")):
            if not path.is_file() or path.name.endswith(".test.ts"):
                continue
            rel = path.relative_to(ROOT).as_posix()
            for idx, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), start=1):
                if "pocketbase" in line.lower():
                    findings.append(f"PocketBase zamiast PG w {rel}:{idx}: {line.strip()[:100]}")

    return len(findings) == 0, findings[:10]


def check_sql_params() -> tuple[bool, list[str]]:
    """Zakaz interpolacji {{ }} w packages/db/*.ts (bez *.test.ts)."""
    findings: list[str] = []
    db_dir = ROOT / "packages/db"
    if db_dir.is_dir():
        for path in sorted(db_dir.rglob("*.ts")):
            if path.name.endswith(".test.ts"):
                continue
            rel = path.relative_to(ROOT).as_posix()
            for idx, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), start=1):
                if "{{" in line:
                    findings.append(f"interpolacja '{{{{' w SQL {rel}:{idx}: {line.strip()[:100]}")
    return len(findings) == 0, findings[:10]


def print_compact_tail(output: str, tail_lines: int) -> None:
    lines = output.splitlines()
    if not lines:
        return
    omitted = len(lines) - tail_lines
    if omitted > 0:
        print(f"  [... pominięto {omitted} wcześniejszych linii ...]")
        lines = lines[-tail_lines:]
    for line in lines:
        print(f"  {line}")


def run_inline_checks(compact: bool = False) -> tuple[int, int, list[str]]:
    passed = 0
    failed = 0
    errors: list[str] = []

    inline_checks = [
        ("secrets-diff", check_secrets_in_diff),
        ("prompts-lint", check_prompts_lint),
        ("sql-params", check_sql_params),
    ]
    for name, fn in inline_checks:
        if not compact:
            print(f"[RUN] {name}")
        ok, details = fn()
        if ok:
            passed += 1
            print(f"[PASS] {name}")
        else:
            failed += 1
            errors.append(f"Check '{name}' nie powiódł się ({len(details)} znalezisk).")
            print(f"[FAIL] {name}")
            for item in details:
                print(f"  {item}")

    return passed, failed, errors


def run_project_checks(compact: bool = False, tail_lines: int = COMPACT_TAIL_LINES) -> tuple[int, int, list[str]]:
    passed, failed, errors = run_inline_checks(compact=compact)

    if not PROJECT_CHECKS:
        return passed, failed, errors

    for name, cmd in PROJECT_CHECKS:
        if not compact:
            print(f"[RUN] {name}: {' '.join(cmd)}")
        try:
            if compact:
                proc = subprocess.run(
                    cmd,
                    cwd=ROOT,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    check=False,
                )
            else:
                proc = subprocess.run(cmd, cwd=ROOT, check=False)
        except FileNotFoundError:
            failed += 1
            errors.append(f"Check '{name}': nie znaleziono polecenia '{cmd[0]}'.")
            continue

        if proc.returncode == 0:
            passed += 1
            print(f"[PASS] {name}")
        else:
            failed += 1
            errors.append(f"Check '{name}' zakończony kodem {proc.returncode}.")
            print(f"[FAIL] {name} (exit {proc.returncode})")
            if compact and proc.stdout:
                print_compact_tail(proc.stdout, tail_lines)

    return passed, failed, errors


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Uniwersalna bramka weryfikacji projektu (B0 + PROJECT_CHECKS)."
    )
    parser.add_argument(
        "--compact",
        action="store_true",
        help="Tryb zwięzły (dla Orkiestratora): ukrywa logi zielonych checków i skraca fail do ostatnich linii.",
    )
    parser.add_argument(
        "--tail",
        type=int,
        default=COMPACT_TAIL_LINES,
        help=f"Limit ostatnich linii per nieudany check w trybie --compact (domyślnie: {COMPACT_TAIL_LINES}).",
    )
    parser.add_argument(
        "--b0-only",
        action="store_true",
        help="Uruchom wyłącznie szybką bramkę B0 (pliki harnessu, placeholdery, higiena Git) — np. do hooka pre-commit.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    tail_lines = max(1, args.tail)

    branch = get_git_branch()
    branch_label = f" @ {branch}" if branch else ""
    flags = []
    if args.compact:
        flags.append("compact")
    if args.b0_only:
        flags.append("b0-only")
    mode_label = f" [{', '.join(flags)}]" if flags else ""
    print(f"=== verify.py ({ROOT.name}{branch_label}){mode_label} ===")

    errors: list[str] = []
    warnings: list[str] = []

    e_files, w_files = check_harness_files()
    errors.extend(e_files)
    warnings.extend(w_files)

    e_git, w_git = check_git_hygiene()
    errors.extend(e_git)
    warnings.extend(w_git)

    passed = 0
    failed = 0
    if not args.b0_only:
        passed, failed, e_checks = run_project_checks(compact=args.compact, tail_lines=tail_lines)
        errors.extend(e_checks)

    for w in warnings:
        print(f"[WARN] {w}")
    for e in errors:
        print(f"[ERROR] {e}")

    b0_ok = not e_files and not e_git
    checks_summary = "skipped (--b0-only)" if args.b0_only else f"pass={passed} fail={failed}"
    print(
        f"=== PODSUMOWANIE: B0={'PASS' if b0_ok else 'FAIL'} | "
        f"project_checks {checks_summary} | warnings={len(warnings)} ==="
    )
    return 0 if not errors else 1


if __name__ == "__main__":
    sys.exit(main())
