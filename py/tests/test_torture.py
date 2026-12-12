from __future__ import annotations

import zipfile
from io import BytesIO

import pytest

import supaxlsx
from supaxlsx import XLSXError


def _make_raw_zip(entries: list[tuple[str, bytes]], *, trailing: bytes = b"") -> bytes:
    bio = BytesIO()
    with zipfile.ZipFile(bio, "w", compression=zipfile.ZIP_STORED) as zf:
        for name, data in entries:
            zf.writestr(name, data)
    return bio.getvalue() + trailing


def _minimal_xlsx(
    overrides: dict[str, str | bytes] | None = None, *, trailing: bytes = b""
) -> bytes:
    entries: dict[str, bytes] = {
        "_rels/.rels": (
            b'<?xml version="1.0"?>'
            b'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/'
            b'relationships"><Relationship Id="rId1" Type="http://schemas.'
            b'openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
            b'Target="xl/workbook.xml"/></Relationships>'
        ),
        "xl/workbook.xml": (
            b'<?xml version="1.0"?>'
            b'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/'
            b'2006/main" xmlns:r="http://schemas.openxmlformats.org/'
            b'officeDocument/2006/relationships"><sheets><sheet name="S1" '
            b'sheetId="1" r:id="rId1"/></sheets></workbook>'
        ),
        "xl/_rels/workbook.xml.rels": (
            b'<?xml version="1.0"?>'
            b'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/'
            b'relationships"><Relationship Id="rId1" Type="http://schemas.'
            b'openxmlformats.org/officeDocument/2006/relationships/worksheet" '
            b'Target="worksheets/sheet1.xml"/></Relationships>'
        ),
        "xl/worksheets/sheet1.xml": (
            b'<?xml version="1.0"?>'
            b'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/'
            b'2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>k'
            b'</t></is></c></row><row r="2"><c r="A2"><v>42</v></c></row>'
            b"</sheetData></worksheet>"
        ),
    }
    if overrides:
        for k, v in overrides.items():
            entries[k] = v.encode("utf-8") if isinstance(v, str) else v
    return _make_raw_zip(list(entries.items()), trailing=trailing)


def test_25_plus_real_world_ooxml_and_zip_quirks() -> None:
    # 1. Windows '\' path separators in ZIP entries
    win_zip = _make_raw_zip(
        [
            (
                "_rels\\.rels",
                (
                    b'<Relationships><Relationship Id="rId1" '
                    b'Type="http://schemas.openxmlformats.org/officeDocument/2006/'
                    b'relationships/officeDocument" Target="xl\\workbook.xml"/>'
                    b"</Relationships>"
                ),
            ),
            (
                "xl\\workbook.xml",
                (
                    b'<workbook><sheets><sheet name="Win" sheetId="1" '
                    b'r:id="rId1"/></sheets></workbook>'
                ),
            ),
            (
                "xl\\_rels\\workbook.xml.rels",
                (
                    b'<Relationships><Relationship Id="rId1" '
                    b'Type="http://schemas.openxmlformats.org/officeDocument/2006/'
                    b'relationships/worksheet" Target="worksheets\\sheet1.xml"/>'
                    b"</Relationships>"
                ),
            ),
            (
                "xl\\worksheets\\sheet1.xml",
                (
                    b'<worksheet><sheetData><row><c t="inlineStr"><is><t>ok</t></is>'
                    b"</c></row><row><c><v>7</v></c></row></sheetData></worksheet>"
                ),
            ),
        ]
    )
    assert supaxlsx.loads(win_zip) == [{"ok": 7}]

    # 2. Trailing padding bytes after EOCD
    assert supaxlsx.loads(_minimal_xlsx(trailing=b"\x00" * 24)) == [{"k": 42}]

    # 3. UTF-8 BOM on workbook & worksheet XML
    bom = b"\xef\xbb\xbf"
    bom_zip = _minimal_xlsx(
        {
            "xl/workbook.xml": bom
            + (
                b'<workbook><sheets><sheet name="BOM" sheetId="1" '
                b'r:id="rId1"/></sheets></workbook>'
            ),
            "xl/worksheets/sheet1.xml": bom
            + (
                b'<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is>'
                b'<t>col</t></is></c></row><row r="2"><c r="A2"><v>99</v></c>'
                b"</row></sheetData></worksheet>"
            ),
        }
    )
    assert supaxlsx.workbook.inspect(bom_zip)["sheet_names"] == ["BOM"]
    assert supaxlsx.loads(bom_zip) == [{"col": 99}]

    # 4+: Namespace prefixes, self-closing tags, missing styles, OOB style & SST,
    # negative SST, "TRUE"/"false", rich inline, <rPh>, _x000D_, CDATA, missing r=
    weird_sheet = _minimal_xlsx(
        {
            "xl/sharedStrings.xml": (
                "<sst><si><t>hdr</t></si><si><t>only0</t></si></sst>"
            ),
            "xl/worksheets/sheet1.xml": (
                '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/'
                'spreadsheetml/2006/main">'
                '<x:dimension ref="A1:XFD1048576"/>'
                "<x:sheetData>"
                '<x:row r="1">'
                '<x:c r="A1" t="s"><x:v>0</x:v></x:c>'
                '<x:c r="B1" t="inlineStr"><x:is><x:t>b</x:t></x:is></x:c>'
                '<x:c r="C1" t="inlineStr"><x:is><x:t>flag</x:t></x:is></x:c>'
                '<x:c r="D1" t="inlineStr"><x:is><x:t>oob_sst</x:t></x:is></x:c>'
                '<x:c r="E1" t="inlineStr"><x:is><x:t>rich</x:t></x:is></x:c>'
                '<x:c r="F1" t="inlineStr"><x:is><x:t>esc</x:t></x:is></x:c>'
                "</x:row>"
                '<x:row r="2">'
                '<x:c s="999"><x:v>123</x:v></x:c>'
                '<x:c t="inlineStr"><x:is><x:t/></x:is></x:c>'
                '<x:c t="b"><x:v>TRUE</x:v></x:c>'
                '<x:c t="s"><x:v>9999</x:v></x:c>'
                '<x:c t="inlineStr"><x:is><x:r><x:t>foo</x:t></x:r>'
                "<x:r><x:t>bar</x:t></x:r><x:rPh><x:t>RUBY</x:t></x:rPh>"
                "</x:is></x:c>"
                '<x:c t="inlineStr"><x:is><x:t>line1_x000D__x000A_line2'
                "</x:t></x:is></x:c>"
                "</x:row>"
                '<x:row r="3"><x:c/><x:c r="B3" t="str"><x:f/><x:v/></x:c>'
                '<x:c r="C3" t="b"><x:v>false</x:v></x:c>'
                '<x:c r="D3" t="s"><x:v>-1</x:v></x:c>'
                '<x:c r="E3" t="str"><x:v><![CDATA[hi & bye]]></x:v></x:c>'
                "</x:row>"
                "<x:row/>"
                "</x:sheetData></x:worksheet>"
            ),
        }
    )
    assert supaxlsx.loads(weird_sheet) == [
        {
            "hdr": 123,
            "b": "",
            "flag": True,
            "oob_sst": None,
            "rich": "foobar",
            "esc": "line1\r\nline2",
        },
        {
            "hdr": None,
            "b": "",
            "flag": False,
            "oob_sst": None,
            "rich": "hi & bye",
            "esc": None,
        },
    ]

    # Out-of-bounds col AAAAA1 safely ignored/rejected without OOM
    dos_col = _minimal_xlsx(
        {
            "xl/worksheets/sheet1.xml": (
                '<worksheet><sheetData><row r="1"><c r="AAAAA1"><v>1</v></c>'
                "</row></sheetData></worksheet>"
            )
        }
    )
    with pytest.raises(XLSXError):
        supaxlsx.loads(dos_col, header=False)


def test_1000_case_deterministic_mutation_fuzzer() -> None:
    seed_xlsx = supaxlsx.workbook.dumps(
        [
            supaxlsx.Sheet(
                name="Main",
                header=True,
                data=[
                    {"a": 1, "b": "hello", "c": True, "d": supaxlsx.Formula("A2*2", 2)},
                    {
                        "a": 3,
                        "b": "world",
                        "c": False,
                        "d": supaxlsx.Formula("SUM(A2:A3)", 4),
                    },
                ],
            )
        ]
    )

    state = 0x9E37_79B9

    def next_u32() -> int:
        nonlocal state
        state = (state ^ ((state << 13) & 0xFFFF_FFFF)) & 0xFFFF_FFFF
        state = (state ^ (state >> 17)) & 0xFFFF_FFFF
        state = (state ^ ((state << 5) & 0xFFFF_FFFF)) & 0xFFFF_FFFF
        return state

    for it in range(1000):
        mode = it % 4
        if mode == 0:
            buf = bytearray(seed_xlsx)
            for _ in range(1 + (next_u32() % 6)):
                idx = next_u32() % len(buf)
                buf[idx] ^= 1 + (next_u32() % 255)
            mutated = bytes(buf)
        elif mode == 1:
            cut = next_u32() % max(1, len(seed_xlsx) - 1)
            mutated = seed_xlsx[:cut]
        elif mode == 2:
            pad_len = 1 + (next_u32() % 40)
            pad = bytes(next_u32() & 0xFF for _ in range(pad_len))
            mutated = seed_xlsx + pad
        else:
            garbled = (
                f'<worksheet><sheetData><row r="{next_u32() % 20}">'
                f'<c r="A1" t="{"s" if it % 2 == 0 else "b"}">'
                f"<v>{next_u32()}</v></c>"
                f"</row></sheetData></worksheet>"
            )
            mutated = _minimal_xlsx({"xl/worksheets/sheet1.xml": garbled})

        try:
            supaxlsx.workbook.loads(mutated, evaluate=(it % 5 == 0))
        except (XLSXError, ValueError, OSError, KeyError):
            pass
