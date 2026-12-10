"""Zero-dependency CLI for supaxlsx (`inspect`, `convert`, `eval`, `validate`)."""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import json
import re
import sys
import xml.etree.ElementTree as ET
import zipfile
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from . import (
    ErrorValue,
    Formula,
    FormulaEngine,
    Sheet,
    load,
    workbook,
)


def _json_default(obj: Any) -> Any:
    if isinstance(obj, (dt.datetime, dt.date)):
        return obj.isoformat()
    if isinstance(obj, Formula):
        return obj.value
    if isinstance(obj, ErrorValue):
        return obj.value
    raise TypeError(f"Object of type {type(obj).__name__} is not JSON serializable")


def _scalar_for_csv(val: Any) -> Any:
    if val is None:
        return ""
    if isinstance(val, (dt.datetime, dt.date)):
        return val.isoformat()
    if isinstance(val, Formula):
        return _scalar_for_csv(val.value)
    if isinstance(val, ErrorValue):
        return val.value
    return val


def _coerce_csv_value(raw: str) -> Any:
    if raw == "":
        return None
    low = raw.lower()
    if low == "true":
        return True
    if low == "false":
        return False
    try:
        return int(raw)
    except ValueError:
        pass
    try:
        val = float(raw)
        if val == val:
            return val
    except ValueError:
        pass
    return raw


def _parse_sheet_selector(raw: str | None) -> int | str | None:
    if raw is None:
        return None
    return int(raw) if re.fullmatch(r"-?\d+", raw) else raw


def _validate_xlsx(path: Path) -> dict[str, Any]:
    entries = 0
    sheets: list[str] = []
    try:
        info = workbook.inspect(path)
        sheets = list(info["sheet_names"])
        wb = workbook.load(path, header=False)
        if not wb["sheets"]:
            return {
                "valid": False,
                "sheets": sheets,
                "entries": entries,
                "error": "Workbook contains no worksheets",
            }
        with zipfile.ZipFile(path, "r") as zf:
            bad = zf.testzip()
            if bad is not None:
                return {
                    "valid": False,
                    "sheets": sheets,
                    "entries": entries,
                    "error": f"Corrupt CRC on entry: {bad}",
                }
            infos = zf.infolist()
            entries = len(infos)
            for zi in infos:
                low = zi.filename.lower()
                if low.endswith((".xml", ".rels")):
                    raw_xml = zf.read(zi.filename)
                    if b"<!DOCTYPE" in raw_xml or b"<!ENTITY" in raw_xml:
                        return {
                            "valid": False,
                            "sheets": sheets,
                            "entries": entries,
                            "error": f"Disallowed DTD declaration in {zi.filename}",
                        }
                    ET.fromstring(raw_xml)
        return {
            "valid": True,
            "sheets": sheets,
            "entries": entries,
        }
    except Exception as exc:
        return {
            "valid": False,
            "sheets": sheets,
            "entries": entries,
            "error": str(exc),
        }


def _cmd_inspect(args: argparse.Namespace) -> int:
    info = workbook.inspect(Path(args.file))
    if args.json:
        sys.stdout.write(json.dumps(info, indent=2, default=_json_default) + "\n")
    else:
        sheets = ", ".join(info["sheet_names"])
        sys.stdout.write(
            f"Sheets ({len(info['sheets'])}): {sheets} (date1904={info['date1904']})\n"
        )
    return 0


def _cmd_convert(args: argparse.Namespace) -> int:
    in_path = Path(args.input)
    out_path = Path(args.output)
    in_ext = in_path.suffix.lower()
    out_ext = out_path.suffix.lower()

    if in_ext == ".xlsx":
        sel = _parse_sheet_selector(args.sheet)
        if out_ext == ".csv":
            rows = load(
                in_path,
                sheet=sel,
                header=False,
                evaluate=args.eval,
                dates="iso",
            )
            with out_path.open("w", newline="", encoding="utf-8") as fh:
                writer = csv.writer(fh)
                for row in rows:
                    writer.writerow([_scalar_for_csv(c) for c in row])
            return 0
        if out_ext in (".json", ".jsonl"):
            rows = load(
                in_path,
                sheet=sel,
                header=True,
                evaluate=args.eval,
                dates="iso",
            )
            plain_rows = [dict(r) for r in rows]
            if out_ext == ".jsonl":
                text = "\n".join(
                    json.dumps(r, default=_json_default) for r in plain_rows
                )
                out_path.write_text((text + "\n") if text else "", encoding="utf-8")
            else:
                out_path.write_text(
                    json.dumps(plain_rows, indent=2, default=_json_default) + "\n",
                    encoding="utf-8",
                )
            return 0
        if out_ext == ".xlsx":
            if args.eval:
                out_path.write_bytes(FormulaEngine(in_path).to_bytes())
            else:
                wb = workbook.load(in_path, header=False, formulas=True)
                sheets = [
                    Sheet(name=s["name"], header=False, data=s["rows"])
                    for s in wb["sheets"]
                ]
                workbook.dump(
                    sheets, out_path, date1904=bool(wb.get("date1904", False))
                )
            return 0

    if out_ext == ".xlsx":
        sheet_name = args.sheet or "Sheet1"
        if in_ext == ".csv":
            with in_path.open("r", newline="", encoding="utf-8") as fh:
                aoa = [[_coerce_csv_value(c) for c in row] for row in csv.reader(fh)]
            workbook.dump(
                [Sheet(name=sheet_name, header=False, data=aoa)],
                out_path,
                evaluate=args.eval,
            )
            return 0
        if in_ext == ".json":
            payload = json.loads(in_path.read_text(encoding="utf-8"))
            is_aoa = (
                isinstance(payload, list)
                and bool(payload)
                and isinstance(payload[0], list)
            )
            workbook.dump(
                [Sheet(name=sheet_name, header=not is_aoa, data=payload)],
                out_path,
                evaluate=args.eval,
            )
            return 0
        if in_ext == ".jsonl":
            objs = [
                json.loads(line)
                for line in in_path.read_text(encoding="utf-8").splitlines()
                if line.strip()
            ]
            workbook.dump(
                [Sheet(name=sheet_name, header=True, data=objs)],
                out_path,
                evaluate=args.eval,
            )
            return 0

    sys.stderr.write(f"Unsupported conversion: {in_ext} -> {out_ext}\n")
    return 1


def _cmd_eval(args: argparse.Namespace) -> int:
    in_path = Path(args.input)
    out_path = Path(args.output) if args.output else in_path
    eng = FormulaEngine(in_path)
    out_path.write_bytes(eng.to_bytes())
    sys.stdout.write(f"Evaluated {len(eng.sheet_names)} sheet(s) -> {out_path}\n")
    return 0


def _cmd_validate(args: argparse.Namespace) -> int:
    res = _validate_xlsx(Path(args.file))
    if args.json:
        sys.stdout.write(json.dumps(res, indent=2) + "\n")
    elif res["valid"]:
        sys.stdout.write(
            f"VALID ({res['entries']} entries, {len(res['sheets'])} sheets)\n"
        )
    else:
        sys.stderr.write(f"INVALID: {res['error']}\n")
    return 0 if res["valid"] else 1


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="supaxlsx", description="Fast zero-dep XLSX toolkit"
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_ins = sub.add_parser("inspect", help="Inspect workbook sheets and metadata")
    p_ins.add_argument("file")
    p_ins.add_argument("--json", action="store_true")
    p_ins.set_defaults(func=_cmd_inspect)

    p_conv = sub.add_parser(
        "convert", help="Convert between .xlsx and .csv/.json/.jsonl"
    )
    p_conv.add_argument("input")
    p_conv.add_argument("output")
    p_conv.add_argument("--sheet", default=None)
    p_conv.add_argument("--eval", action="store_true")
    p_conv.set_defaults(func=_cmd_convert)

    p_eval = sub.add_parser("eval", help="Evaluate formulas and write cached values")
    p_eval.add_argument("input")
    p_eval.add_argument("-o", "--output", default=None)
    p_eval.set_defaults(func=_cmd_eval)

    p_val = sub.add_parser("validate", help="Validate ZIP and OOXML structure")
    p_val.add_argument("file")
    p_val.add_argument("--json", action="store_true")
    p_val.set_defaults(func=_cmd_validate)

    args = parser.parse_args(list(argv) if argv is not None else None)
    try:
        return int(args.func(args))
    except Exception as exc:
        if getattr(args, "json", False):
            sys.stdout.write(json.dumps({"error": str(exc)}, indent=2) + "\n")
        else:
            sys.stderr.write(f"Error: {exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
