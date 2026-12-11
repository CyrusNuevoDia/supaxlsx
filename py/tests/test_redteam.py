from __future__ import annotations

import io
import warnings
import zipfile

import pytest

import supaxlsx
from supaxlsx import SecurityLimits, XLSXError, XLSXLimitError, XLSXSecurityError

WB_XML = (
    b'<workbook><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>'
)
RELS_XML = (
    b'<Relationships><Relationship Id="rId1" '
    b'Target="worksheets/sheet1.xml"/></Relationships>'
)


def _raw_zip(entries: list[tuple[str, bytes]]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries:
            zf.writestr(name, data)
    return buf.getvalue()


def test_rejects_zip_bomb_size_and_ratio() -> None:
    big_row = b'<row><c t="inlineStr"><is><t>AAAAAAAAAAAA</t></is></c></row>' * 10_000
    xml = (
        b'<?xml version="1.0"?><worksheet><sheetData>'
        + big_row
        + b"</sheetData></worksheet>"
    )
    bomb = _raw_zip(
        [
            ("xl/workbook.xml", WB_XML),
            ("xl/_rels/workbook.xml.rels", RELS_XML),
            ("xl/worksheets/sheet1.xml", xml),
        ]
    )

    with pytest.raises(XLSXLimitError):
        supaxlsx.loads(
            bomb,
            limits=SecurityLimits(max_entry_uncompressed_bytes=256 * 1024),
        )

    with pytest.raises(XLSXLimitError):
        supaxlsx.loads(
            bomb,
            limits=SecurityLimits(
                max_compression_ratio=20.0, ratio_grace_bytes=100 * 1024
            ),
        )

    with pytest.raises(XLSXLimitError):
        for _ in supaxlsx.stream.loads(
            bomb,
            limits=SecurityLimits(max_entry_uncompressed_bytes=256 * 1024),
        ):
            pass


def test_rejects_path_traversal_and_duplicate_entries() -> None:
    for bad in ["../evil.xml", "xl/../../etc/passwd", "/etc/passwd", "C:\\evil.xml"]:
        raw = _raw_zip([("a" * len(bad), b"x")])
        patched = raw.replace(b"a" * len(bad), bad.encode("utf-8"))
        with pytest.raises(XLSXSecurityError):
            supaxlsx.workbook.inspect(patched)

    with warnings.catch_warnings():
        warnings.simplefilter("ignore", UserWarning)
        dup = _raw_zip(
            [
                ("xl/workbook.xml", b"<workbook><sheets/></workbook>"),
                ("xl/workbook.xml", b"<workbook><sheets/></workbook>"),
            ]
        )
    with pytest.raises(XLSXSecurityError):
        supaxlsx.workbook.inspect(dup)


def test_rejects_xxe_corrupt_crc_truncated_and_bad_utf8() -> None:
    xxe = _raw_zip(
        [
            ("xl/workbook.xml", WB_XML),
            ("xl/_rels/workbook.xml.rels", RELS_XML),
            (
                "xl/worksheets/sheet1.xml",
                b'<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM '
                b'"file:///etc/passwd">]><worksheet><sheetData/></worksheet>',
            ),
        ]
    )
    with pytest.raises(XLSXSecurityError):
        supaxlsx.loads(xxe)

    valid = supaxlsx.dumps([{"a": 1, "b": "hello"}])
    corrupted = bytearray(valid)
    corrupted[len(corrupted) // 2] ^= 0xFF
    with pytest.raises(XLSXError):
        supaxlsx.loads(bytes(corrupted))

    with pytest.raises(XLSXError):
        supaxlsx.workbook.inspect(valid[:20])

    bad_utf8 = _raw_zip(
        [
            ("xl/workbook.xml", WB_XML),
            ("xl/_rels/workbook.xml.rels", RELS_XML),
            (
                "xl/worksheets/sheet1.xml",
                b'<?xml version="1.0"?><worksheet><sheetData><row>'
                b'<c t="inlineStr"><is><t>\xff\xfe</t></is></c>'
                b"</row></sheetData></worksheet>",
            ),
        ]
    )
    with pytest.raises(XLSXSecurityError):
        supaxlsx.loads(bad_utf8)


def test_case_duplicate_traversal_zip64_missing_and_fake_eocd() -> None:
    case_dup = _raw_zip(
        [
            ("xl/workbook.xml", WB_XML),
            ("XL/WORKBOOK.XML", WB_XML),
            ("xl/_rels/workbook.xml.rels", RELS_XML),
            ("xl/worksheets/sheet1.xml", b"<worksheet><sheetData/></worksheet>"),
        ]
    )
    with pytest.raises(XLSXSecurityError):
        supaxlsx.workbook.inspect(case_dup)

    ext_and_trav = _raw_zip(
        [
            (
                "_rels/.rels",
                b'<?xml version="1.0"?>'
                b'<Relationships xmlns="http://schemas.openxmlformats.org/'
                b'package/2006/relationships">'
                b'<Relationship Id="rId1" '
                b'Type="http://schemas.openxmlformats.org/officeDocument/'
                b'2006/relationships/officeDocument" '
                b'Target="/../../etc/passwd"/>'
                b"</Relationships>",
            ),
            ("xl/workbook.xml", WB_XML),
        ]
    )
    with pytest.raises(XLSXSecurityError):
        supaxlsx.workbook.inspect(ext_and_trav)

    # Fake EOCD signature inside trailing comment still finds real EOCD
    good = supaxlsx.dumps([{"a": 1}])
    eocd_pos = good.rfind(b"PK\x05\x06")
    with_fake_comment = (
        good[: eocd_pos + 20] + b"\x08\x00" + b"PK\x05\x06\x00\x00\x00\x00"
    )
    assert supaxlsx.loads(with_fake_comment) == [{"a": 1}]

    # Writer rejects invalid sheet names & case-insensitive duplicates
    with pytest.raises(XLSXError):
        supaxlsx.dumps([{"a": 1}], sheet_name="Bad:Name")
    with pytest.raises(XLSXError):
        supaxlsx.workbook.dumps(
            [
                supaxlsx.Sheet(name="Sales", data=[[1]]),
                supaxlsx.Sheet(name="sales", data=[[2]]),
            ]
        )

    # Col wrap cell ref GKGWBYLWRXTLPR1 rejected
    bad_ref = _raw_zip(
        [
            ("xl/workbook.xml", WB_XML),
            ("xl/_rels/workbook.xml.rels", RELS_XML),
            (
                "xl/worksheets/sheet1.xml",
                b'<?xml version="1.0"?><worksheet><sheetData><row r="1">'
                b'<c r="GKGWBYLWRXTLPR1"><v>1</v></c>'
                b"</row></sheetData></worksheet>",
            ),
        ]
    )
    with pytest.raises(XLSXError):
        supaxlsx.loads(bad_ref, header=False)
