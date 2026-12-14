"""excel_writer — create, extend and read .xlsx workbooks (openpyxl).

Safety rules baked in: absolute paths only, no `..`, only `.xlsx`, `create` never overwrites an existing
file (it adds _2, _3 …), text starting with "=" is stored as text (never as a formula), and the handler
never raises — every problem comes back as `outcome.failed`.
"""
from __future__ import annotations

import os
import re
from collections import Counter
from datetime import date, datetime
from pathlib import Path, PureWindowsPath

from core import outcome

try:
    from ultron_agent import risk
    risk.register("excel_writer", read=("read", "info"))
except Exception:       # the tool also loads outside the agent package (plain assistant mode)
    pass

MAX_ROWS = 20000
MAX_COLS = 100
MAX_CELL = 32000
MAX_READ_ROWS = 500
MAX_FILE_BYTES = 25 * 1024 * 1024
_ISO_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ISO_DATETIME = re.compile(r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?Z?$")
_BAD_NAME = re.compile(r'[<>:"/\\|?*\x00-\x1f{}]')
_BAD_SHEET = re.compile(r"[\[\]:*?/\\]")


class _Refused(Exception):
    """A problem the user can act on; the message becomes the `reason`."""


# ── paths ────────────────────────────────────────────────────────────────────
def _abs_dir(value) -> str:
    text = str(value or "").strip().strip('"')
    win = PureWindowsPath(text)
    if not text or not (win.drive and win.root):
        raise _Refused("a full path is needed (like C:\\Users\\me\\Documents), not a relative one")
    if ".." in re.split(r"[\\/]", text):
        raise _Refused("paths containing '..' are not allowed")
    return text


def _xlsx_path(value) -> Path:
    text = _abs_dir(value)
    if not text.lower().endswith(".xlsx"):
        raise _Refused("only .xlsx files are supported")
    return Path(text)


def _file_name(template, now: datetime) -> str:
    text = str(template or "").strip() or "Export_{datetime}.xlsx"
    text = text.replace("{datetime}", now.strftime("%Y-%m-%d_%H-%M")).replace("{date}", now.strftime("%Y-%m-%d"))
    if re.search(r"[\\/]", text) or ".." in text:
        raise _Refused("name_template must be a file name only (no folders, no '..')")
    stem, ext = os.path.splitext(text)
    if ext and ext.lower() != ".xlsx":
        raise _Refused("only .xlsx files are supported")
    stem = _BAD_NAME.sub("_", stem).strip(" .") or "Export"
    return stem[:120] + ".xlsx"


def _unique(folder: Path, name: str) -> Path:
    stem = name[:-5]
    candidate, n = folder / name, 1
    while candidate.exists():
        n += 1
        candidate = folder / f"{stem}_{n}.xlsx"
    return candidate


# ── cells ────────────────────────────────────────────────────────────────────
def _cell_value(v):
    if v is None:
        return ""
    if isinstance(v, bool):
        return "yes" if v else "no"
    if isinstance(v, (int, float)):
        return v
    text = str(v).strip()[:MAX_CELL]
    text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", text)       # characters .xlsx cannot hold
    try:
        if _ISO_DATE.match(text):
            return datetime.strptime(text, "%Y-%m-%d")
        if _ISO_DATETIME.match(text):
            return datetime.fromisoformat(text.rstrip("Z").replace(" ", "T"))
    except ValueError:
        pass
    return text


def _put(ws, row: int, col: int, value):
    from openpyxl.styles import Alignment
    cell = ws.cell(row=row, column=col, value=_cell_value(value))
    if isinstance(cell.value, str) and cell.value.startswith("="):
        cell.data_type = "s"                                          # text, never a formula
    if isinstance(cell.value, datetime):
        has_time = cell.value.time() != datetime.min.time() or (isinstance(value, str) and ("T" in value or ":" in value))
        cell.number_format = "yyyy-mm-dd hh:mm" if has_time else "yyyy-mm-dd"
        cell.alignment = Alignment(horizontal="left", vertical="top")
    elif isinstance(cell.value, str) and (len(cell.value) > 60 or "\n" in cell.value):
        cell.alignment = Alignment(wrap_text=True, vertical="top")
    else:
        cell.alignment = Alignment(vertical="top")
    return cell


def _text_list(value, what: str) -> list[str]:
    if isinstance(value, str):
        value = [p for p in re.split(r"[,;\n]", value)]
    if not isinstance(value, (list, tuple)) or not value:
        raise _Refused(f"{what} must be a non-empty list")
    out = [str(c).strip() for c in value]
    if len(out) > MAX_COLS or not all(out):
        raise _Refused(f"{what} must be 1-{MAX_COLS} non-empty names")
    return out


def _rows(value, width: int | None = None) -> list[list]:
    if value is None:
        value = []
    if not isinstance(value, (list, tuple)):
        raise _Refused("rows must be a list of rows")
    if len(value) > MAX_ROWS:
        raise _Refused(f"too many rows (limit {MAX_ROWS})")
    out = []
    for r in value:
        if isinstance(r, dict):
            r = list(r.values())
        if not isinstance(r, (list, tuple)):
            r = [r]                                                   # a bare value becomes a one-cell row
        r = list(r)[:MAX_COLS]
        if width:
            r = (r + [""] * width)[:width]
        out.append(r)
    return out


def _sheet_name(value, default="Sheet1") -> str:
    name = _BAD_SHEET.sub("-", str(value or "").strip()).strip("'")[:31]
    return name or default


def _autosize(ws, header_row: int, ncols: int):
    from openpyxl.utils import get_column_letter
    for c in range(1, ncols + 1):
        longest = 0
        for r in range(header_row, ws.max_row + 1):
            v = ws.cell(row=r, column=c).value
            if v is None:
                continue
            size = 10 if isinstance(v, datetime) else max(len(x) for x in str(v).split("\n"))
            longest = max(longest, size)
        ws.column_dimensions[get_column_letter(c)].width = max(12, min(60, longest + 3))


def _style_header(ws, row: int, ncols: int):
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    thin = Side(style="thin", color="FFBFBFBF")
    for c in range(1, ncols + 1):
        cell = ws.cell(row=row, column=c)
        cell.font = Font(bold=True, color="FFFFFFFF")
        cell.fill = PatternFill("solid", start_color="FF1F4E78", end_color="FF1F4E78")
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        cell.border = Border(bottom=thin)


# ── actions ──────────────────────────────────────────────────────────────────
def _create(p: dict) -> str:
    from openpyxl import Workbook
    from openpyxl.styles import Font
    from openpyxl.utils import get_column_letter

    folder = Path(_abs_dir(p.get("folder")))
    columns = _text_list(p.get("columns"), "columns")
    rows = _rows(p.get("rows"), len(columns))
    name = _file_name(p.get("name_template"), datetime.now())
    summary_col = None
    if p.get("summary") in (True, "true", "True", "yes"):
        wanted = str(p.get("summary_column") or "").strip().lower()
        if not wanted:
            raise _Refused("summary needs summary_column (the column to count)")
        lowered = [c.lower() for c in columns]
        if wanted not in lowered:
            raise _Refused(f"summary_column {p.get('summary_column')!r} is not one of the columns")
        summary_col = lowered.index(wanted)

    wb = Workbook()
    ws = wb.active
    ws.title = _sheet_name(p.get("sheet"))
    ncols, header_row = len(columns), 1
    title = str(p.get("title") or "").strip()
    if title:
        ws.cell(row=1, column=1, value=title[:250]).font = Font(bold=True, size=14)
        header_row = 2
    for i, col in enumerate(columns, 1):
        ws.cell(row=header_row, column=i, value=col)
    _style_header(ws, header_row, ncols)
    for r, row in enumerate(rows, header_row + 1):
        for c, v in enumerate(row, 1):
            _put(ws, r, c, v)
    last = header_row + max(len(rows), 1)
    ws.freeze_panes = ws.cell(row=header_row + 1, column=1)
    ws.auto_filter.ref = f"A{header_row}:{get_column_letter(ncols)}{last}"
    _autosize(ws, header_row, ncols)
    if title:
        ws.row_dimensions[1].height = 22

    if summary_col is not None:
        counts = Counter((str(r[summary_col]).strip() or "(blank)") for r in rows)
        sm = wb.create_sheet("Summary")
        sm.cell(row=1, column=1, value=columns[summary_col])
        sm.cell(row=1, column=2, value="Count")
        _style_header(sm, 1, 2)
        for i, (key, n) in enumerate(sorted(counts.items(), key=lambda kv: (-kv[1], kv[0])), 2):
            _put(sm, i, 1, key)
            sm.cell(row=i, column=2, value=n)
        total = len(counts) + 2
        sm.cell(row=total, column=1, value="Total").font = Font(bold=True)
        sm.cell(row=total, column=2, value=len(rows)).font = Font(bold=True)
        sm.freeze_panes = "A2"
        _autosize(sm, 1, 2)

    folder.mkdir(parents=True, exist_ok=True)
    target = _unique(folder, name)
    wb.save(target)
    if not target.is_file() or target.stat().st_size == 0:
        return outcome.failed("create", "the file was not written", path=str(target))
    return outcome.done("create", path=str(target), rows=len(rows), columns=", ".join(columns),
                        sheets=", ".join(wb.sheetnames))


def _load(path: Path, **kw):
    from openpyxl import load_workbook
    if not path.is_file():
        raise _Refused("that file does not exist")
    if path.stat().st_size > MAX_FILE_BYTES:
        raise _Refused("that file is too large")
    return load_workbook(path, **kw)


def _pick_sheet(wb, sheet):
    if not sheet:
        return wb.active
    if sheet in wb.sheetnames:
        return wb[sheet]
    raise _Refused(f"no sheet named {sheet!r}; sheets are: {', '.join(wb.sheetnames)}")


def _append(p: dict) -> str:
    path = _xlsx_path(p.get("path"))
    wb = _load(path)
    ws = _pick_sheet(wb, p.get("sheet"))
    ncols = ws.max_column or 1
    rows = _rows(p.get("rows"), ncols)
    if not rows:
        raise _Refused("rows is empty — nothing to add")
    for r, row in enumerate(rows, ws.max_row + 1):
        for c, v in enumerate(row, 1):
            _put(ws, r, c, v)
    if ws.auto_filter.ref:
        from openpyxl.utils import get_column_letter
        first = ws.auto_filter.ref.split(":")[0]
        ws.auto_filter.ref = f"{first}:{get_column_letter(ncols)}{ws.max_row}"
    wb.save(path)
    return outcome.done("append", path=str(path), sheet=ws.title, rows_added=len(rows), total_rows=ws.max_row)


def _read(p: dict) -> str:
    path = _xlsx_path(p.get("path"))
    try:
        limit = max(1, min(int(p.get("max_rows") or 50), MAX_READ_ROWS))
    except (TypeError, ValueError):
        limit = 50
    wb = _load(path, data_only=True)
    ws = _pick_sheet(wb, p.get("sheet"))
    lines, total = [], 0
    for row in ws.iter_rows(values_only=True):
        if all(v is None or v == "" for v in row):
            continue
        total += 1
        if total <= limit:
            cells = [v.isoformat(sep=" ") if isinstance(v, (datetime, date)) else ("" if v is None else str(v)) for v in row]
            lines.append(" | ".join(c.replace("\n", " ") for c in cells))
    head = outcome.done("read", path=str(path), sheet=ws.title, rows_returned=len(lines), total_rows=total,
                        truncated=total > limit)
    return head + "\n" + outcome.untrusted("file", "\n".join(lines))


def _info(p: dict) -> str:
    path = _xlsx_path(p.get("path"))
    wb = _load(path)
    parts = []
    for ws in wb.worksheets:
        header = [str(c.value) for c in next(ws.iter_rows(min_row=1, max_row=1), []) if c.value is not None]
        parts.append(f"{ws.title}: {ws.max_row} rows x {ws.max_column} columns; first row: {', '.join(header)[:200]}")
    return outcome.done("info", path=str(path), size_bytes=path.stat().st_size, sheets=len(wb.sheetnames),
                        details=" || ".join(parts)[:1500])


_ACTIONS = {"create": _create, "append": _append, "read": _read, "info": _info}


def excel_writer(parameters: dict, player=None) -> str:
    action = "excel_writer"
    try:
        p = parameters if isinstance(parameters, dict) else {}
        action = str(p.get("action") or "").strip().lower()
        fn = _ACTIONS.get(action)
        if fn is None:
            return outcome.failed(action or "excel_writer", "action must be one of: create, append, read, info")
        return fn(p)
    except _Refused as e:
        return outcome.failed(action, str(e))
    except PermissionError:
        return outcome.failed(action, "the file or folder cannot be written — it may be open in Excel")
    except Exception as e:
        return outcome.failed(action, f"unexpected problem: {type(e).__name__}: {e}"[:300])


_STR_ARRAY = {"type": "ARRAY", "items": {"type": "STRING"}}

TOOL = {
    "name": "excel_writer",
    "description": ("Creates and edits Excel (.xlsx) files: create a new formatted table (header, filters, frozen row, "
                    "optional title and per-value summary sheet), append rows, read a sheet, or get file info. "
                    "Never overwrites: a new file gets _2, _3 if the name exists. Absolute paths only."),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {"type": "STRING", "description": "create | append | read | info"},
            "folder": {"type": "STRING", "description": "create: absolute folder (created if missing)"},
            "name_template": {"type": "STRING",
                              "description": "create: file name; {date} and {datetime} are replaced, e.g. Defects_{datetime}.xlsx"},
            "sheet": {"type": "STRING", "description": "Sheet name (create: name of the data sheet)"},
            "columns": {**_STR_ARRAY, "description": "create: column headers"},
            "rows": {"type": "ARRAY", "items": _STR_ARRAY,
                     "description": "create/append: list of rows, each a list of cell texts (ISO dates become real dates)"},
            "title": {"type": "STRING", "description": "create: optional title shown above the table"},
            "summary": {"type": "BOOLEAN", "description": "create: add a Summary sheet counting rows per value of summary_column"},
            "summary_column": {"type": "STRING", "description": "create: the column header to count (with summary=true)"},
            "path": {"type": "STRING", "description": "append/read/info: absolute path of an existing .xlsx file"},
            "max_rows": {"type": "INTEGER", "description": "read: rows to return (default 50, max 500)"},
        },
        "required": ["action"],
    },
    "handler": excel_writer,
}
