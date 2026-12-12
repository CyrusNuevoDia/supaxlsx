from __future__ import annotations

import io
import zipfile
from datetime import datetime

import supaxlsx
from supaxlsx import Formula

NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
NS_SS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
RT_DOC = (
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"
)
RT_WS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"
NS_DOC_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"


def _make_raw_xlsx(entries: dict[str, bytes | str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, content in entries.items():
            raw = content.encode("utf-8") if isinstance(content, str) else content
            zf.writestr(name, raw)
    return buf.getvalue()


def test_ooxml_namespaces_absolute_rels_hidden_rich_rph_and_shared_formulas() -> None:
    raw = _make_raw_xlsx(
        {
            "_rels/.rels": (
                f'<?xml version="1.0"?><Relationships xmlns="{NS_REL}">'
                f'<Relationship Id="rId1" Type="{RT_DOC}" Target="/xl/workbook.xml"/>'
                "</Relationships>"
            ),
            "xl/workbook.xml": (
                '<?xml version="1.0"?>'
                f'<x:workbook xmlns:x="{NS_SS}" xmlns:r="{NS_DOC_REL}">'
                "<x:sheets>"
                '<x:sheet name="Hidden" sheetId="1" state="hidden" r:id="rId1"/>'
                '<x:sheet name="Main" sheetId="2" state="veryHidden" r:id="rId2"/>'
                "</x:sheets></x:workbook>"
            ),
            "xl/_rels/workbook.xml.rels": (
                f'<?xml version="1.0"?><Relationships xmlns="{NS_REL}">'
                f'<Relationship Id="rId1" Type="{RT_WS}" '
                'Target="/xl/worksheets/sheet1.xml"/>'
                f'<Relationship Id="rId2" Type="{RT_WS}" '
                'Target="worksheets/SHEET2.XML"/>'
                "</Relationships>"
            ),
            "xl/styles.xml": (
                f'<?xml version="1.0"?><styleSheet xmlns="{NS_SS}">'
                '<numFmts count="2">'
                '<numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>'
                '<numFmt numFmtId="165" formatCode="0.00&quot; d&quot;"/>'
                "</numFmts>"
                '<cellXfs count="3"><xf numFmtId="0"/>'
                '<xf numFmtId="164" applyNumberFormat="1"/>'
                '<xf numFmtId="165" applyNumberFormat="1"/>'
                "</cellXfs></styleSheet>"
            ),
            "xl/sharedStrings.xml": (
                f'<?xml version="1.0"?><sst xmlns="{NS_SS}">'
                '<si><r><t xml:space="preserve">Tokyo </t></r>'
                "<r><t>Tower</t></r>"
                '<rPh sb="0" eb="5"><t>とうきょう</t></rPh></si>'
                "<si><t>_x005F_x000D_ and _x000A_</t></si>"
                "</sst>"
            ),
            "xl/worksheets/sheet1.xml": (
                f'<?xml version="1.0"?><worksheet xmlns="{NS_SS}">'
                '<sheetData><row><c t="inlineStr"><is><t>k</t></is></c></row>'
                '<row><c t="n"><v>42</v></c></row></sheetData></worksheet>'
            ),
            "xl/worksheets/sheet2.xml": (
                f'<?xml version="1.0"?><x:worksheet xmlns:x="{NS_SS}"><x:sheetData>'
                '<x:row><x:c t="inlineStr"><x:is><x:t>text</x:t></x:is></x:c>'
                '<x:c t="inlineStr"><x:is><x:t>date</x:t></x:is></x:c>'
                '<x:c t="inlineStr"><x:is><x:t>num</x:t></x:is></x:c>'
                '<x:c t="inlineStr"><x:is><x:t>f</x:t></x:is></x:c></x:row>'
                '<x:row><x:c t="s"><x:v>0</x:v></x:c><x:c s="1"><x:v>45658</x:v></x:c>'
                '<x:c s="2"><x:v>12.5</x:v></x:c>'
                '<x:c><x:f t="shared" ref="D2:D3" si="0">C2*10</x:f>'
                "<x:v>125</x:v></x:c></x:row>"
                '<x:row><x:c t="s"><x:v>1</x:v></x:c>'
                '<x:c t="d"><x:v>2025-06-01T00:00:00Z</x:v></x:c>'
                '<x:c t="str"><x:v>ok</x:v></x:c>'
                '<x:c><x:f t="shared" si="0"/><x:v>99</x:v></x:c></x:row>'
                "</x:sheetData></x:worksheet>"
            ),
        }
    )

    info = supaxlsx.workbook.inspect(raw)
    assert [(s["name"], s["state"]) for s in info["sheets"]] == [
        ("Hidden", "hidden"),
        ("Main", "veryHidden"),
    ]
    assert supaxlsx.loads(raw, sheet="Hidden") == [{"k": 42}]

    s2 = supaxlsx.loads(raw, sheet="Main", formulas=True)
    assert s2 == [
        {
            "text": "Tokyo Tower",
            "date": datetime(2025, 1, 1, 0, 0, 0),
            "num": 12.5,
            "f": Formula("C2*10", 125),
        },
        {
            "text": "_x000D_ and \n",
            "date": datetime(2025, 6, 1, 0, 0, 0),
            "num": "ok",
            "f": Formula("C3*10", 99),
        },
    ]


def test_ooxml_entities_cdata_styles_and_dates_quirks() -> None:
    raw = _make_raw_xlsx(
        {
            "_rels/.rels": (
                f'<?xml version="1.0"?><Relationships xmlns="{NS_REL}">'
                f'<Relationship Id="rId1" Type="{RT_DOC}" Target="xl/workbook.xml"/>'
                "</Relationships>"
            ),
            "xl/workbook.xml": (
                f'<?xml version="1.0"?>'
                f'<workbook xmlns="{NS_SS}" xmlns:r="{NS_DOC_REL}">'
                '<sheets><sheet name="Q1" sheetId="1" r:id="rId1"/></sheets>'
                "<definedNames>"
                '<definedName name="MyConst"><![CDATA[10+20]]></definedName>'
                "</definedNames>"
                "</workbook>"
            ),
            "xl/_rels/workbook.xml.rels": (
                f'<?xml version="1.0"?><Relationships xmlns="{NS_REL}">'
                f'<Relationship Id="rId1" Type="{RT_WS}" '
                'Target="worksheets/sheet%201.xml"/>'
                '<Relationship Id="rId2" '
                'Type="http://schemas.openxmlformats.org/officeDocument/'
                '2006/relationships/hyperlink" '
                'Target="https://example.com" TargetMode="External"/>'
                "</Relationships>"
            ),
            "xl/styles.xml": (
                f'<?xml version="1.0"?><styleSheet xmlns="{NS_SS}">'
                '<numFmts count="1">'
                '<numFmt numFmtId="164" formatCode="&quot;d&quot;ay 0"/>'
                "</numFmts>"
                '<cellXfs count="1"><xf numFmtId="164"/></cellXfs>'
                "<extLst><![CDATA[<raw/>]]></extLst>"
                "</styleSheet>"
            ),
            "xl/worksheets/sheet 1.xml": (
                f'<?xml version="1.0"?><worksheet xmlns="{NS_SS}"><sheetData>'
                "<row>"
                '<c r="A1" t="inlineStr"><is><t>'
                "&#00000000000000000065;</t></is></c>"
                '<c r="B1" t="str"><v><![CDATA[&amp;]]></v></c>'
                '<c r="B1"/>'
                '<c r="C1" t="e"><v/></c>'
                '<c r="D1" s="0"><v>45000</v></c>'
                '<c r="E1"><v>1e12</v></c>'
                "</row>"
                "<row>"
                '<c r="A2"><f t="shared" ref="A2:B2" si="0">Q1!C1</f><v>0</v></c>'
                '<c r="B2"><f t="shared" si="0"/><v>0</v></c>'
                "</row>"
                "</sheetData></worksheet>"
            ),
        }
    )
    rows = supaxlsx.loads(raw, header=False, formulas=True)
    assert rows[0][0] == "A"
    assert rows[0][1] is None
    assert rows[0][2] == supaxlsx.ErrorValue("#VALUE!")
    assert rows[0][3] == 45000  # "d"ay must NOT trigger date detection
    assert rows[0][4] == 1e12  # extreme serial safely remains float
    assert rows[1][1] == supaxlsx.Formula("Q1!D1", 0)

    # Invalid uppercase &#X41; and surrogate &#xD800; char refs rejected
    import pytest

    wb_base = {
        "_rels/.rels": (
            f'<?xml version="1.0"?><Relationships xmlns="{NS_REL}">'
            f'<Relationship Id="rId1" Type="{RT_DOC}" Target="xl/workbook.xml"/>'
            "</Relationships>"
        ),
        "xl/workbook.xml": (
            f'<?xml version="1.0"?><workbook xmlns="{NS_SS}" xmlns:r="{NS_DOC_REL}">'
            '<sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>'
        ),
        "xl/_rels/workbook.xml.rels": (
            f'<?xml version="1.0"?><Relationships xmlns="{NS_REL}">'
            f'<Relationship Id="rId1" Type="{RT_WS}" Target="worksheets/sheet1.xml"/>'
            "</Relationships>"
        ),
    }

    for bad_ref in ("&#X41;", "&#xD800;"):
        bad_raw = _make_raw_xlsx(
            {
                **wb_base,
                "xl/worksheets/sheet1.xml": (
                    f'<?xml version="1.0"?><worksheet xmlns="{NS_SS}"><sheetData>'
                    f'<row><c r="A1" t="inlineStr"><is><t>{bad_ref}</t></is></c>'
                    "</row></sheetData></worksheet>"
                ),
            }
        )
        with pytest.raises(supaxlsx.XLSXError):
            supaxlsx.loads(bad_raw, header=False)

    # Check str+CDATA without overwrite
    raw_cdata = _make_raw_xlsx(
        {
            **wb_base,
            "xl/worksheets/sheet1.xml": (
                f'<?xml version="1.0"?><worksheet xmlns="{NS_SS}"><sheetData>'
                '<row><c r="A1" t="str"><v><![CDATA[&amp;]]></v></c></row>'
                "</sheetData></worksheet>"
            ),
        }
    )
    assert supaxlsx.loads(raw_cdata, header=False) == [("&amp;",)]
