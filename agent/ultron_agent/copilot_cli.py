"""One place that knows how to run the GitHub Copilot CLI non-interactively on Windows.

Two Windows facts this hides:
  * the CLI is launched through an npm `.cmd` shim, and Windows refuses any argument that contains a newline
    (error UnsupportedWindowsCommandValue); very long arguments also hit the 8 191-character command limit;
  * so a prompt with line breaks (or a long one) is written to a private temp file and the CLI is told to read
    exactly that one file, with a read permission scoped to that single path.
"""
from __future__ import annotations

import shutil
import subprocess
import tempfile
from pathlib import Path

INLINE_LIMIT = 1200


def find_cli() -> str | None:
    return shutil.which("copilot")


def _posix(path: Path | str) -> str:
    return str(path).replace("\\", "/")


def invoke(prompt: str, args: list[str] | tuple[str, ...] = (), cwd: str | None = None, timeout: float = 600,
           runner=subprocess.run, cli: str | None = None):
    """Runs `copilot -p <prompt> --no-ask-user --silent <args>` and returns the CompletedProcess.
    Raises FileNotFoundError when the CLI is missing, subprocess.TimeoutExpired on timeout."""
    cli = cli or find_cli()
    if not cli:
        raise FileNotFoundError("the Copilot CLI is not installed or not on PATH")
    tmp = None
    arg_prompt = prompt
    extra: list[str] = []
    if "\n" in prompt or "\r" in prompt or len(prompt) > INLINE_LIMIT:
        tmp = Path(tempfile.mkdtemp(prefix="ultron-copilot-"))
        brief = tmp / "brief.txt"
        brief.write_text(prompt, encoding="utf-8")
        arg_prompt = (f"Read the file {_posix(brief)} and do exactly what it says. "
                      f"Your entire reply must be only what that file asks for.")
        extra.append(f"--allow-tool=read({_posix(brief)})")
    try:
        return runner([cli, "-p", arg_prompt, "--no-ask-user", "--silent", *extra, *args], cwd=cwd,
                      capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout,
                      stdin=subprocess.DEVNULL)
    finally:
        if tmp is not None:
            shutil.rmtree(tmp, ignore_errors=True)
