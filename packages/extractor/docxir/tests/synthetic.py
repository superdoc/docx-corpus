"""Synthetic edge-case .docx packages built from raw OOXML, each with the checks it must pass.

Every marker is an alphanumeric token so markdown escaping cannot hide it.
"""

import io
import re
import zipfile

NS = (
    'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
    'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" '
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
    'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" '
    'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" '
    'xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" '
    'xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" '
    'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" '
    'mc:Ignorable="w14 wps"'
)
STRICT_NS = (
    'xmlns:w="http://purl.oclc.org/ooxml/wordprocessingml/main" '
    'xmlns:r="http://purl.oclc.org/ooxml/officeDocument/relationships"'
)
RT = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
CT_W = "application/vnd.openxmlformats-officedocument.wordprocessingml"

STYLES = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles {NS}>
<w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="22"/><w:lang w:val="en-US" w:eastAsia="zh-CN" w:bidi="ar-SA"/></w:rPr></w:rPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="berschrift2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:rPr><w:sz w:val="56"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="ClauseHead"><w:name w:val="Clause Head"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="2"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/></w:style>
</w:styles>"""

NUMBERING = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering {NS}>
<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="multilevel"/>
<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2."/></w:lvl>
<w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="(%3)"/></w:lvl>
</w:abstractNum>
<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>
<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val=""/><w:rPr><w:rFonts w:ascii="Symbol" w:hAnsi="Symbol"/></w:rPr></w:lvl>
</w:abstractNum>
<w:abstractNum w:abstractNumId="2"><w:multiLevelType w:val="singleLevel"/>
<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="upperRoman"/><w:lvlText w:val="Article %1"/></w:lvl>
</w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
<w:num w:numId="3"><w:abstractNumId w:val="2"/></w:num>
</w:numbering>"""


def p(text, style=None, extra_ppr="", runs=None):
    ppr = ""
    if style or extra_ppr:
        ppr = "<w:pPr>" + (f'<w:pStyle w:val="{style}"/>' if style else "") + extra_ppr + "</w:pPr>"
    body = runs if runs is not None else r(text)
    return f"<w:p>{ppr}{body}</w:p>"


def r(text, rpr=""):
    return f'<w:r>{"<w:rPr>" + rpr + "</w:rPr>" if rpr else ""}<w:t xml:space="preserve">{text}</w:t></w:r>'


def tc(content, tcpr=""):
    if not content.startswith("<w:"):
        content = p(content)
    return f'<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/>{tcpr}</w:tcPr>{content}</w:tc>'


def tbl(rows, cols):
    grid = "".join('<w:gridCol w:w="2000"/>' for _ in range(cols))
    return (
        f'<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>{grid}</w:tblGrid>'
        + "".join(rows)
        + "</w:tbl>"
    )


def tr(cells, trpr=""):
    return f"<w:tr>{'<w:trPr>' + trpr + '</w:trPr>' if trpr else ''}{''.join(cells)}</w:tr>"


def doc(body, sect="", ns=NS):
    sect = sect or '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>'
    return (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document {ns}><w:body>{body}{sect}'
        f"</w:body></w:document>"
    )


def story(root, inner, ns=NS):
    return f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:{root} {ns}>{inner}</w:{root}>'


def entry(z, name, data):
    """Writes a zip entry with a fixed timestamp, so the same case always has the same bytes."""
    z.writestr(zipfile.ZipInfo(name, date_time=(2024, 1, 1, 0, 0, 0)), data, zipfile.ZIP_DEFLATED)


def write_docx(
    document, parts=None, rels=None, overrides=None, defaults=None, strict=False, main_override=True
):
    """The package as bytes. parts: {path: bytes|str}; rels: [(rid, type, target, external)] for
    document.xml.rels."""
    parts = dict(parts or {})
    rels = list(rels or [])
    overrides = dict(overrides or {})
    parts.setdefault("word/styles.xml", STYLES)
    parts.setdefault("word/numbering.xml", NUMBERING)
    if not any(t == "styles" for _, t, _, _ in rels):
        rels.append(("rIdStyles", "styles", "styles.xml", False))
    if not any(t == "numbering" for _, t, _, _ in rels):
        rels.append(("rIdNum", "numbering", "numbering.xml", False))
    overrides.setdefault("/word/styles.xml", f"{CT_W}.styles+xml")
    overrides.setdefault("/word/numbering.xml", f"{CT_W}.numbering+xml")
    rt = "http://purl.oclc.org/ooxml/officeDocument/relationships" if strict else RT
    dflt = {
        "rels": "application/vnd.openxmlformats-package.relationships+xml",
        "xml": "application/xml",
    }
    dflt.update(defaults or {})
    ct = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    ]
    ct += [f'<Default Extension="{k}" ContentType="{v}"/>' for k, v in dflt.items()]
    if main_override:
        ct.append(
            f'<Override PartName="/word/document.xml" ContentType="{CT_W}.document.main+xml"/>'
        )
    ct += [f'<Override PartName="{k}" ContentType="{v}"/>' for k, v in overrides.items()]
    ct.append("</Types>")
    pkg_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        f'<Relationship Id="rId1" Type="{rt}/officeDocument" Target="word/document.xml"/>'
        "</Relationships>"
    )
    doc_rels = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    ]
    for rid, typ, target, ext in rels:
        full = typ if typ.startswith("http") else f"{rt}/{typ}"
        doc_rels.append(
            f'<Relationship Id="{rid}" Type="{full}" Target="{target}"'
            + (' TargetMode="External"' if ext else "")
            + "/>"
        )
    doc_rels.append("</Relationships>")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        entry(z, "[Content_Types].xml", "\n".join(ct))
        entry(z, "_rels/.rels", pkg_rels)
        entry(z, "word/document.xml", document)
        entry(z, "word/_rels/document.xml.rels", "\n".join(doc_rels))
        for k, v in parts.items():
            entry(z, k, v)
    return buf.getvalue()


CASES = {}


def case(name, desc, checks, kind="text"):
    def deco(fn):
        CASES[name] = {"desc": desc, "checks": checks, "build": fn, "kind": kind}
        return fn

    return deco


@case(
    "merged_cells",
    "gridSpan and vMerge: merged text appears once, in row order",
    [
        {"count": "Spanhead", "n": 1},
        {"count": "Vmerged", "n": 1},
        {"order": ["Spanhead", "Cellc1", "Vmerged", "Cellb2", "Cellc2", "Cellb3", "Cellc3"]},
    ],
)
def _merged():
    rows = [
        tr([tc("Spanhead", '<w:gridSpan w:val="2"/>'), tc("Cellc1")]),
        tr([tc("Vmerged", '<w:vMerge w:val="restart"/>'), tc("Cellb2"), tc("Cellc2")]),
        tr([tc(p(""), "<w:vMerge/>"), tc("Cellb3"), tc("Cellc3")]),
    ]
    return write_docx(doc(p("Intro") + tbl(rows, 3) + p("Outro")))


@case(
    "nested_table",
    "table inside a cell: inner text once, in place",
    [
        {"count": "Innera", "n": 1},
        {"count": "Innerd", "n": 1},
        {
            "order": [
                "Outera",
                "Innera",
                "Innerb",
                "Innerc",
                "Innerd",
                "Outerb",
                "Outerc",
                "Afternested",
            ]
        },
    ],
)
def _nested():
    inner = tbl([tr([tc("Innera"), tc("Innerb")]), tr([tc("Innerc"), tc("Innerd")])], 2)
    outer = tbl(
        [tr([tc(p("Outera") + inner + p("")), tc("Outerb")]), tr([tc("Outerc"), tc("Outerd")])], 2
    )
    return write_docx(doc(outer + p("Afternested")))


@case(
    "sdt_wrapped",
    "content controls at block, run, cell and row level",
    [
        {"contains": "Sdtblockone"},
        {"contains": "Sdtblocktwo"},
        {"contains": "Sdtrunvalue"},
        {"contains": "Sdtcellvalue"},
        {"contains": "Sdtrowvalue"},
        {"count": "Sdtblockone", "n": 1},
        {
            "order": [
                "Sdtblockone",
                "Sdtblocktwo",
                "Plainmiddle",
                "Sdtrunvalue",
                "Sdtcellvalue",
                "Sdtrowvalue",
            ]
        },
    ],
)
def _sdt():
    blk = (
        '<w:sdt><w:sdtPr><w:alias w:val="Body"/><w:tag w:val="body"/><w:id w:val="1"/></w:sdtPr>'
        f"<w:sdtContent>{p('Sdtblockone')}{p('Sdtblocktwo')}</w:sdtContent></w:sdt>"
    )
    run = p(
        "",
        runs=r("Name: ")
        + '<w:sdt><w:sdtPr><w:alias w:val="Name"/><w:text/></w:sdtPr><w:sdtContent>'
        + r("Sdtrunvalue")
        + "</w:sdtContent></w:sdt>"
        + r(" end"),
    )
    cell_sdt = (
        '<w:sdt><w:sdtPr><w:alias w:val="Cell"/></w:sdtPr><w:sdtContent>'
        + tc("Sdtcellvalue")
        + "</w:sdtContent></w:sdt>"
    )
    row_sdt = (
        '<w:sdt><w:sdtPr><w:alias w:val="Row"/></w:sdtPr><w:sdtContent>'
        + tr([tc("Sdtrowvalue"), tc("Rowtwo")])
        + "</w:sdtContent></w:sdt>"
    )
    table = tbl([tr([cell_sdt, tc("Plaincell")]), row_sdt], 2)
    return write_docx(doc(blk + p("Plainmiddle") + run + table))


@case(
    "tracked_changes",
    "accepted view: insertions kept, deletions and move sources dropped",
    [
        {"contains": "Insertedword"},
        {"absent": "Deletedword"},
        {"count": "Movedword", "n": 1},
        {"absent": "Deletedrow"},
        {"contains": "Keptrow"},
        {"order": ["Basestart", "Insertedword", "Baseend"]},
    ],
)
def _tracked():
    a = 'w:id="{}" w:author="Tester" w:date="2024-01-01T00:00:00Z"'
    para1 = p(
        "",
        runs=r("Basestart ")
        + f"<w:ins {a.format(1)}>"
        + r("Insertedword ")
        + "</w:ins>"
        + f'<w:del {a.format(2)}><w:r><w:delText xml:space="preserve">Deletedword </w:delText></w:r></w:del>'
        + r("Baseend"),
    )
    para2 = p(
        "", runs=f"<w:moveFrom {a.format(3)}>" + r("Movedword") + "</w:moveFrom>" + r(" stays")
    )
    para3 = p(
        "", runs=r("Destination ") + f"<w:moveTo {a.format(4)}>" + r("Movedword") + "</w:moveTo>"
    )
    rows = [
        tr([tc("Keptrow"), tc("Keptcell")]),
        tr(
            [
                tc(
                    p(
                        "",
                        runs=f"<w:del {a.format(5)}><w:r><w:delText>Deletedrow</w:delText></w:r></w:del>",
                    )
                ),
                tc(
                    p(
                        "",
                        runs=f"<w:del {a.format(6)}><w:r><w:delText>Deletedrowtwo</w:delText></w:r></w:del>",
                    )
                ),
            ],
            f"<w:del {a.format(7)}/>",
        ),
    ]
    return write_docx(doc(para1 + para2 + para3 + tbl(rows, 2)))


def fld(instr, result, ffdata=""):
    begin = f'<w:r><w:fldChar w:fldCharType="begin">{ffdata}</w:fldChar></w:r>'
    return (
        begin
        + f'<w:r><w:instrText xml:space="preserve">{instr}</w:instrText></w:r>'
        + '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
        + result
        + '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
    )


@case(
    "fields",
    "field results kept, field codes dropped (incl. nested IF/MERGEFIELD, FORMTEXT, fldSimple)",
    [
        {"contains": "Mergeresult"},
        {"contains": "Linkresult"},
        {"contains": "Formvalue"},
        {"contains": "Ifresult"},
        {"contains": "Simpleresult"},
        {"absent": "MERGEFIELD"},
        {"absent": "HYPERLINK"},
        {"absent": "FORMTEXT"},
        {"absent": "Truebranch"},
        {"absent": "Nestedcode"},
    ],
)
def _fields():
    merge = p("", runs=r("Dear ") + fld(" MERGEFIELD FirstName ", r("Mergeresult")))
    link = p("", runs=fld(' HYPERLINK "http://example.com/" ', r("Linkresult")))
    ff = '<w:ffData><w:name w:val="Text1"/><w:enabled/><w:textInput/></w:ffData>'
    form = p("", runs=r("Field: ") + fld(" FORMTEXT ", r("Formvalue"), ff))
    nested_instr = (
        '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> IF </w:instrText></w:r>'
        + fld(" MERGEFIELD Flag ", r("Nestedcode"))
        + '<w:r><w:instrText xml:space="preserve"> = "1" "Truebranch" "Falsebranch" </w:instrText></w:r>'
        + '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
        + r("Ifresult")
        + '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
    )
    nested = p("", runs=nested_instr)
    simple = p(
        "",
        runs='<w:fldSimple w:instr=" DATE \\@ &quot;yyyy&quot; ">'
        + r("Simpleresult")
        + "</w:fldSimple>",
    )
    return write_docx(doc(merge + link + form + nested + simple))


@case(
    "rtl",
    "Arabic and Hebrew in logical order",
    [{"contains": "مرحبا بالعالم"}, {"contains": "שלום עולם"}, {"contains": "Latinmix"}],
)
def _rtl():
    ar = p("", extra_ppr="<w:bidi/>", runs=r("مرحبا بالعالم", '<w:rtl/><w:lang w:bidi="ar-SA"/>'))
    he = p(
        "",
        extra_ppr="<w:bidi/>",
        runs=r("שלום עולם", '<w:rtl/><w:lang w:bidi="he-IL"/>') + r(" Latinmix"),
    )
    return write_docx(doc(ar + he))


@case(
    "cjk",
    "Chinese, Japanese, Korean text and ruby base",
    [
        {"contains": "中华人民共和国合同法"},
        {"contains": "東京都の天気"},
        {"contains": "대한민국 헌법"},
        {"contains": "漢字"},
    ],
)
def _cjk():
    ruby = (
        '<w:r><w:ruby><w:rubyPr><w:rubyAlign w:val="distributeSpace"/><w:hps w:val="10"/><w:hpsRaise w:val="18"/>'
        '<w:hpsBaseText w:val="21"/><w:lid w:val="ja-JP"/></w:rubyPr><w:rt>'
        + r("かんじ")
        + "</w:rt><w:rubyBase>"
        + r("漢字")
        + "</w:rubyBase></w:ruby></w:r>"
    )
    body = (
        p("", runs=r("中华人民共和国合同法", '<w:lang w:eastAsia="zh-CN"/>'))
        + p("", runs=r("東京都の天気", '<w:lang w:eastAsia="ja-JP"/>'))
        + p("", runs=r("대한민국 헌법", '<w:lang w:eastAsia="ko-KR"/>'))
        + p("", runs=ruby)
    )
    return write_docx(doc(body))


def textbox_run(text):
    choice = (
        '<mc:Choice Requires="wps"><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" '
        'relativeHeight="1" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/>'
        '<wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH>'
        '<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>'
        '<wp:extent cx="1828800" cy="457200"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapSquare wrapText="bothSides"/>'
        '<wp:docPr id="1" name="Text Box 1"/><wp:cNvGraphicFramePr/><a:graphic><a:graphicData '
        'uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"/>'
        '<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1828800" cy="457200"/></a:xfrm><a:prstGeom prst="rect">'
        "<a:avLst/></a:prstGeom></wps:spPr><wps:txbx><w:txbxContent>"
        + p(text)
        + "</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>"
        "</mc:Choice>"
    )
    fallback = (
        '<mc:Fallback><w:pict><v:shape id="tb1" type="#_x0000_t202" style="width:144pt;height:36pt">'
        "<v:textbox><w:txbxContent>"
        + p(text)
        + "</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback>"
    )
    return "<w:r><mc:AlternateContent>" + choice + fallback + "</mc:AlternateContent></w:r>"


@case(
    "textbox",
    "DrawingML text box with VML fallback once, at its anchor; legacy VML box",
    [
        {"count": "Boxtext", "n": 1},
        {"order": ["Beforebox", "Boxtext", "Afterbox"]},
        {"count": "Vmlboxtext", "n": 1},
    ],
)
def _textbox():
    anchor = p("", runs=r("Beforebox ") + textbox_run("Boxtext"))
    vml = p(
        "",
        runs='<w:r><w:pict><v:shape id="tb2" type="#_x0000_t202" style="width:144pt;height:36pt"><v:textbox>'
        "<w:txbxContent>"
        + p("Vmlboxtext")
        + "</w:txbxContent></v:textbox></v:shape></w:pict></w:r>",
    )
    return write_docx(doc(anchor + p("Afterbox") + vml + p("Endtext")))


HIDDEN_PICTURE = (
    '<w:drawing><wp:inline><wp:extent cx="1" cy="1"/><wp:docPr id="2" name="Picture 2"/>'
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
    '<a:blip r:embed="rIdMissing"/></a:graphicData></a:graphic></wp:inline></w:drawing>'
)


@case(
    "hidden_textbox",
    "policy: a text box or picture in a hidden run is not visible in Word, so it is dropped",
    [
        {"contains": "Beforehiddenbox"},
        {"absent": "Charstyleboxtext"},
        {"absent": "Directboxtext"},
        {"contains": "Afterhiddenbox"},
    ],
    kind="policy",
)
def _hidden_textbox():
    hidden_styles = STYLES.replace(
        "</w:styles>",
        '<w:style w:type="character" w:styleId="HiddenChar"><w:name w:val="Hidden Char"/>'
        "<w:rPr><w:vanish/></w:rPr></w:style></w:styles>",
    )
    char_style = textbox_run("Charstyleboxtext").replace(
        "<w:r>", '<w:r><w:rPr><w:rStyle w:val="HiddenChar"/></w:rPr>', 1
    )
    direct = textbox_run("Directboxtext").replace("<w:r>", "<w:r><w:rPr><w:vanish/></w:rPr>", 1)
    picture = f"<w:r><w:rPr><w:vanish/></w:rPr>{HIDDEN_PICTURE}</w:r>"
    body = (
        p("", runs=r("Beforehiddenbox ") + char_style)
        + p("", runs=direct + picture)
        + p("Afterhiddenbox")
    )
    return write_docx(doc(body), {"word/styles.xml": hidden_styles})


@case(
    "sections_headers",
    "two sections, first-page/default/even headers and footers",
    [
        {"contains": "Firstpagehdr"},
        {"contains": "Defaulthdrone"},
        {"contains": "Sectiontwohdr"},
        {"contains": "Evenhdr"},
        {"contains": "Footerone"},
        {"contains": "Sectiononebody"},
        {"contains": "Sectiontwobody"},
    ],
)
def _sections():
    def hdr(t):
        return story("hdr", p(t))

    def ftr(t):
        return story("ftr", p(t))

    parts = {
        "word/header1.xml": hdr("Firstpagehdr"),
        "word/header2.xml": hdr("Defaulthdrone"),
        "word/header3.xml": hdr("Sectiontwohdr"),
        "word/header4.xml": hdr("Evenhdr"),
        "word/footer1.xml": ftr("Footerone"),
        "word/settings.xml": story("settings", "<w:evenAndOddHeaders/>"),
    }
    rels = [
        ("rIdH1", "header", "header1.xml", False),
        ("rIdH2", "header", "header2.xml", False),
        ("rIdH3", "header", "header3.xml", False),
        ("rIdH4", "header", "header4.xml", False),
        ("rIdF1", "footer", "footer1.xml", False),
        ("rIdS", "settings", "settings.xml", False),
    ]
    ov = {f"/word/header{i}.xml": f"{CT_W}.header+xml" for i in range(1, 5)}
    ov["/word/footer1.xml"] = f"{CT_W}.footer+xml"
    ov["/word/settings.xml"] = f"{CT_W}.settings+xml"
    s1 = (
        '<w:sectPr><w:headerReference w:type="first" r:id="rIdH1"/><w:headerReference w:type="default" r:id="rIdH2"/>'
        '<w:headerReference w:type="even" r:id="rIdH4"/><w:footerReference w:type="default" r:id="rIdF1"/>'
        "<w:titlePg/></w:sectPr>"
    )
    s2 = '<w:sectPr><w:headerReference w:type="default" r:id="rIdH3"/></w:sectPr>'
    body = p("Sectiononebody") + p("End of one", extra_ppr=s1) + p("Sectiontwobody")
    return write_docx(doc(body, sect=s2), parts, rels, ov)


@case(
    "notes",
    "footnote and endnote text present; a note whose only reference was deleted is left out",
    [
        {"contains": "Footnotetext"},
        {"contains": "Endnotetext"},
        {"contains": "Bodywithnote"},
        {"absent": "Deletednotetext"},
    ],
)
def _notes():
    sep = (
        '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>'
        '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'
    )
    fn = story(
        "footnotes",
        sep
        + '<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r>'
        + r(" Footnotetext")
        + "</w:p></w:footnote>"
        + '<w:footnote w:id="2"><w:p><w:r><w:footnoteRef/></w:r>'
        + r(" Deletednotetext")
        + "</w:p></w:footnote>",
    )
    en = story(
        "endnotes",
        '<w:endnote w:id="1"><w:p><w:r><w:endnoteRef/></w:r>'
        + r(" Endnotetext")
        + "</w:p></w:endnote>",
    )
    cm = story(
        "comments",
        '<w:comment w:id="0" w:author="Tester" w:initials="T">' + p("Commenttext") + "</w:comment>",
    )
    body = p(
        "",
        runs=r("Bodywithnote")
        + '<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteReference w:id="1"/></w:r>'
        + r(" and endnote")
        + '<w:r><w:endnoteReference w:id="1"/></w:r>'
        + '<w:commentRangeStart w:id="0"/>'
        + r(" commented")
        + '<w:commentRangeEnd w:id="0"/>'
        + '<w:r><w:commentReference w:id="0"/></w:r>'
        + '<w:del w:id="9" w:author="Tester" w:date="2024-01-01T00:00:00Z">'
        + '<w:r><w:footnoteReference w:id="2"/></w:r></w:del>',
    )
    parts = {"word/footnotes.xml": fn, "word/endnotes.xml": en, "word/comments.xml": cm}
    rels = [
        ("rIdFn", "footnotes", "footnotes.xml", False),
        ("rIdEn", "endnotes", "endnotes.xml", False),
        ("rIdCm", "comments", "comments.xml", False),
    ]
    ov = {
        "/word/footnotes.xml": f"{CT_W}.footnotes+xml",
        "/word/endnotes.xml": f"{CT_W}.endnotes+xml",
        "/word/comments.xml": f"{CT_W}.comments+xml",
    }
    return write_docx(doc(body), parts, rels, ov)


@case(
    "hidden_note_reference",
    "policy: a note whose only reference is in a hidden run is not visible in Word, so its "
    "text is dropped and the visible note keeps number 1",
    [
        {"contains": "Shownnotetext"},
        {"absent": "Stylehiddennotetext"},
        {"absent": "Directhiddenendnotetext"},
        {"order": ["Notebody", "Shownnotetext"]},
    ],
    kind="policy",
)
def _hidden_note_reference():
    styles = STYLES.replace(
        "</w:styles>",
        '<w:style w:type="character" w:styleId="HiddenChar"><w:name w:val="Hidden Char"/>'
        "<w:rPr><w:vanish/></w:rPr></w:style></w:styles>",
    )
    fn = story(
        "footnotes",
        '<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r>'
        + r(" Stylehiddennotetext")
        + "</w:p></w:footnote>"
        + '<w:footnote w:id="2"><w:p><w:r><w:footnoteRef/></w:r>'
        + r(" Shownnotetext")
        + "</w:p></w:footnote>",
    )
    en = story(
        "endnotes",
        '<w:endnote w:id="1"><w:p><w:r><w:endnoteRef/></w:r>'
        + r(" Directhiddenendnotetext")
        + "</w:p></w:endnote>",
    )
    body = p(
        "",
        runs=r("Notebody")
        + '<w:r><w:rPr><w:rStyle w:val="HiddenChar"/></w:rPr><w:footnoteReference w:id="1"/></w:r>'
        + '<w:r><w:footnoteReference w:id="2"/></w:r>'
        + '<w:r><w:rPr><w:vanish/></w:rPr><w:endnoteReference w:id="1"/></w:r>',
    )
    parts = {"word/styles.xml": styles, "word/footnotes.xml": fn, "word/endnotes.xml": en}
    rels = [
        ("rIdFn", "footnotes", "footnotes.xml", False),
        ("rIdEn", "endnotes", "endnotes.xml", False),
    ]
    ov = {
        "/word/footnotes.xml": f"{CT_W}.footnotes+xml",
        "/word/endnotes.xml": f"{CT_W}.endnotes+xml",
    }
    return write_docx(doc(body), parts, rels, ov)


@case(
    "headings_lists",
    "heading levels (built-in, localized styleId, outlineLvl style) and list labels",
    [
        {"md_heading": "Headone", "level": 1},
        {"md_heading": "Headtwolocal", "level": 2},
        {"md_heading": "Clauseoutline", "level": 3},
        {"md_list": "Itemone", "label": "1"},
        {"md_list": "Itemtwo", "label": "2"},
        {"md_list": "Subitem", "label": "2.1"},
        {"md_list": "Bulleta"},
        {"md_list": "Articletwo", "label": "Article II"},
    ],
    kind="structure",
)
def _headings():
    def num(nid, lvl):
        return f'<w:numPr><w:ilvl w:val="{lvl}"/><w:numId w:val="{nid}"/></w:numPr>'

    body = (
        p("Doctitle", "Title")
        + p("Headone", "Heading1")
        + p("Intro paragraph text.")
        + p("Headtwolocal", "berschrift2")
        + p("Clauseoutline", "ClauseHead")
        + p("Itemone", "ListParagraph", num(1, 0))
        + p("Itemtwo", "ListParagraph", num(1, 0))
        + p("Subitem", "ListParagraph", num(1, 1))
        + p("Bulleta", "ListParagraph", num(2, 0))
        + p("Bulletb", "ListParagraph", num(2, 0))
        + p("Articleone", None, num(3, 0))
        + p("Articletwo", None, num(3, 0))
    )
    return write_docx(doc(body))


@case(
    "altchunk_html",
    "altChunk HTML part imported inline",
    [{"contains": "Altchunktext"}, {"order": ["Beforechunk", "Altchunktext", "Afterchunk"]}],
)
def _altchunk():
    html = "<html><body><p>Altchunktext from html</p></body></html>"
    body = p("Beforechunk") + '<w:altChunk r:id="rIdAlt"/>' + p("Afterchunk")
    return write_docx(
        doc(body),
        {"word/chunk1.html": html},
        [("rIdAlt", "aFChunk", "chunk1.html", False)],
        defaults={"html": "text/html"},
    )


@case(
    "altchunk_html_nested",
    "altChunk HTML with blocks inside blocks: each text segment appears once, in order",
    [
        {"count": "Cellfirst", "n": 1},
        {"count": "Cellsecond", "n": 1},
        {"absent": "CellfirstCellsecond"},
        {"count": "Divbefore", "n": 1},
        {"count": "Divinside", "n": 1},
        {"count": "Divafter", "n": 1},
        {"absent": "Scriptcode"},
        {"contains": "Inlinebold text"},
        {"order": ["Htmlhead", "Cellfirst", "Cellsecond", "Divbefore", "Divinside", "Divafter"]},
        {"order": ["Divafter", "Scripttail", "Lastline"]},
    ],
)
def _altchunk_nested():
    html = (
        "<html><head><title>Titletext</title></head><body>"
        "<h2>Htmlhead</h2>"
        "<table><tr><td><p>Cellfirst</p><p>Cellsecond</p></td></tr></table>"
        "<div>Divbefore<p>Divinside</p>Divafter</div>"
        "<p><script>Scriptcode</script>Scripttail</p>"
        "<p>Inline<b>bold</b> text<br>Lastline</p>"
        "</body></html>"
    )
    body = p("Beforechunk") + '<w:altChunk r:id="rIdAlt"/>' + p("Afterchunk")
    return write_docx(
        doc(body),
        {"word/chunk1.html": html},
        [("rIdAlt", "aFChunk", "chunk1.html", False)],
        defaults={"html": "text/html"},
    )


@case(
    "altchunk_html_comments",
    "altChunk HTML comments and processing instructions are dropped and the text after them kept",
    [
        {"absent": "Commentbody"},
        {"absent": "Pibody"},
        {"order": ["Commentbefore", "Commentafter", "Piafter", "Bodytail"]},
    ],
)
def _altchunk_comments():
    html = (
        "<html><body>"
        "<p>Commentbefore<!-- Commentbody -->Commentafter</p>"
        "<p>Pibefore<?Pibody?>Piafter</p>"
        "<!-- Commentbody -->Bodytail"
        "</body></html>"
    )
    body = p("Beforechunk") + '<w:altChunk r:id="rIdAlt"/>' + p("Afterchunk")
    return write_docx(
        doc(body),
        {"word/chunk1.html": html},
        [("rIdAlt", "aFChunk", "chunk1.html", False)],
        defaults={"html": "text/html"},
    )


@case(
    "altchunk_later_section",
    "altChunk in the second section: its text stays before that section's footer",
    [
        {"count": "Chunkline", "n": 1},
        {"order": ["Footerone", "Sectiontwobody", "Chunkline", "Sectiontwoend", "Footertwo"]},
    ],
)
def _altchunk_section():
    parts = {
        "word/footer1.xml": story("ftr", p("Footerone")),
        "word/footer2.xml": story("ftr", p("Footertwo")),
        "word/chunk1.txt": "Chunkline",
    }
    rels = [
        ("rIdF1", "footer", "footer1.xml", False),
        ("rIdF2", "footer", "footer2.xml", False),
        ("rIdAlt", "aFChunk", "chunk1.txt", False),
    ]
    ov = {f"/word/footer{i}.xml": f"{CT_W}.footer+xml" for i in (1, 2)}
    s1 = '<w:sectPr><w:footerReference w:type="default" r:id="rIdF1"/></w:sectPr>'
    s2 = '<w:sectPr><w:footerReference w:type="default" r:id="rIdF2"/></w:sectPr>'
    body = (
        p("Sectiononebody", extra_ppr=s1)
        + p("Sectiontwobody")
        + '<w:altChunk r:id="rIdAlt"/>'
        + p("Sectiontwoend")
    )
    return write_docx(doc(body, sect=s2), parts, rels, ov, defaults={"txt": "text/plain"})


@case(
    "shared_list_numbers",
    "lists that share an abstractNum count as Word for Mac 16.118 numbers them: nums share "
    "counters, a skipped level counts as started, a startOverride applies once per num and sets "
    "where its level starts again below a higher one, a num first used at a child level no longer "
    "restarts the parent when it overrides both, a replaced level alone does not change where the "
    "list starts or restart the count, and lvlRestart 0 keeps a level counting",
    [
        {"contains": label}
        for label in (
            *("1. Shareda", "2. Sharedb", "3. Sharedc", "3.1. Sharedd", "3.2. Sharede"),
            *("1.1. Skippeda", "1.2. Skippedb", "2. Skippedc", "2.1. Skippedd"),
            *("1. Parenta", "1.1. Parentb", "1.2. Parentc", "7. Parentd"),
            *("1. Childa", "1.4. Childb", "2. Childc", "2.1. Childd", "3. Childe", "3.4. Childf"),
            *("1. Replaceda", "9) Replacedb", "10) Replacedc", "11. Replacedd"),
            *("1. Changeda", "2) Changedb", "1. Kepta", "1.1. Keptb", "2. Keptc", "2.2. Keptd"),
            *("1) Openeda", "2) Openedb"),
            *("1. Botha", "1.3. Bothb", "2. Bothc", "2.3. Bothd"),
        )
    ],
)
def _shared_list_numbers():
    def level(ilvl, text, start=1, restart=""):
        return (
            f'<w:lvl w:ilvl="{ilvl}"><w:start w:val="{start}"/><w:numFmt w:val="decimal"/>'
            f'{restart}<w:lvlText w:val="{text}"/></w:lvl>'
        )

    def override(ilvl, start, replaced=""):
        return (
            f'<w:lvlOverride w:ilvl="{ilvl}"><w:startOverride w:val="{start}"/>'
            f"{replaced}</w:lvlOverride>"
        )

    changed = f'<w:lvlOverride w:ilvl="0">{level(0, "%1)", 9)}</w:lvlOverride>'
    lists = [
        ("Shared", "", [(0, 0), (1, 0), (0, 0), (1, 1), (0, 1)]),
        ("Skipped", "", [(0, 1), (0, 1), (0, 0), (0, 1)]),
        ("Parent", override(0, 7), [(0, 0), (0, 1), (1, 1), (1, 0)]),
        ("Child", override(1, 4), [(1, 0), (1, 1), (0, 0), (1, 1), (1, 0), (1, 1)]),
        ("Replaced", override(0, 4, level(0, "%1)", 9)), [(0, 0), (1, 0), (1, 0), (0, 0)]),
        ("Changed", changed, [(0, 0), (1, 0)]),
        ("Kept", "", [(0, 0), (0, 1), (0, 0), (0, 1)]),
        ("Opened", changed, [(1, 0), (1, 0)]),
        ("Both", override(0, 7) + override(1, 3), [(0, 0), (1, 1), (1, 0), (1, 1)]),
    ]
    abstracts = nums = body = ""
    for index, (name, second, items) in enumerate(lists):
        restart = '<w:lvlRestart w:val="0"/>' if name == "Kept" else ""
        abstracts += (
            f'<w:abstractNum w:abstractNumId="{index}"><w:multiLevelType w:val="multilevel"/>'
            f"{level(0, '%1.')}{level(1, '%1.%2.', restart=restart)}</w:abstractNum>"
        )
        ids = (2 * index + 1, 2 * index + 2)
        for num_id, changes in zip(ids, ("", second), strict=True):
            nums += f'<w:num w:numId="{num_id}"><w:abstractNumId w:val="{index}"/>{changes}</w:num>'
        for letter, (which, ilvl) in zip("abcdef", items, strict=False):
            num_pr = f'<w:numPr><w:ilvl w:val="{ilvl}"/><w:numId w:val="{ids[which]}"/></w:numPr>'
            body += p(name + letter, extra_ppr=num_pr)
    return write_docx(doc(body), {"word/numbering.xml": story("numbering", abstracts + nums)})


@case(
    "full_width_list",
    "decimalFullWidth list labels use full-width digits, which markdown does not read as "
    "ordered-list markers, so they stay in a bullet item",
    [{"contains": "１. Fullwidthfirst"}, {"contains": "１２. Fullwidthsecond"}],
)
def _full_width_list():
    numbering = story(
        "numbering",
        '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/>'
        '<w:numFmt w:val="decimalFullWidth"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>'
        '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'
        '<w:num w:numId="2"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0">'
        '<w:startOverride w:val="12"/></w:lvlOverride></w:num>',
    )

    def item(text, num_id):
        num_pr = f'<w:numPr><w:ilvl w:val="0"/><w:numId w:val="{num_id}"/></w:numPr>'
        return p(text, extra_ppr=num_pr)

    body = item("Fullwidthfirst", 1) + item("Fullwidthsecond", 2)
    return write_docx(doc(body), {"word/numbering.xml": numbering})


@case(
    "strict_ooxml",
    "ISO Strict namespaces",
    [{"contains": "Stricttext"}, {"contains": "Strictsecond"}],
)
def _strict():
    body = (
        "<w:p><w:r><w:t>Stricttext</w:t></w:r></w:p><w:p><w:r><w:t>Strictsecond</w:t></w:r></w:p>"
    )
    d = (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document {STRICT_NS} w:conformance="strict">'
        f"<w:body>{body}<w:sectPr/></w:body></w:document>"
    )
    strict_styles = STYLES.replace(
        "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
        "http://purl.oclc.org/ooxml/wordprocessingml/main",
    )
    strict_num = NUMBERING.replace(
        "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
        "http://purl.oclc.org/ooxml/wordprocessingml/main",
    )
    return write_docx(
        d, {"word/styles.xml": strict_styles, "word/numbering.xml": strict_num}, strict=True
    )


def backslashed(docx, drop=()):
    """The package with every zip entry named with backslashes, leaving out the entries in drop."""
    source = zipfile.ZipFile(io.BytesIO(docx))
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for info in source.infolist():
            if info.filename not in drop:
                entry(z, info.filename.replace("/", "\\"), source.read(info))
    return buf.getvalue()


@case(
    "backslash_part_names",
    "zip entries named with backslashes, as some Windows tools write them; Word opens these. "
    "The clause heading and the list label come from styles and numbering reached through the "
    "document's relationships",
    [
        {"md_heading": "Backslashclause", "level": 3},
        {"md_list": "Backslashitem", "label": "Article I"},
        {"contains": "Backslashtext"},
    ],
    kind="structure",
)
def _backslash():
    body = (
        p("Backslashclause", "ClauseHead")
        + p("Backslashitem", None, '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr>')
        + p("Backslashtext")
    )
    return backslashed(write_docx(doc(body)))


@case(
    "customxml_smarttag",
    "customXml (block and run) and smartTag wrappers",
    [{"contains": "Customxmlblock"}, {"contains": "Customxmlrun"}, {"contains": "Smarttagrun"}],
)
def _customxml():
    body = (
        '<w:customXml w:element="clause">'
        + p("Customxmlblock")
        + "</w:customXml>"
        + p(
            "",
            runs=r("Start ")
            + '<w:customXml w:element="name">'
            + r("Customxmlrun")
            + "</w:customXml>"
            + '<w:smartTag w:element="place">'
            + r(" Smarttagrun")
            + "</w:smartTag>",
        )
    )
    return write_docx(doc(body))


@case(
    "glossary",
    "glossary (building blocks) text is not document content",
    [{"contains": "Maintext"}, {"absent": "Glossaryonly"}],
)
def _glossary():
    gl = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:glossaryDocument '
        + NS
        + "><w:docParts>"
        '<w:docPart><w:docPartPr><w:name w:val="Block"/><w:category><w:name w:val="General"/>'
        '<w:gallery w:val="placeholder"/></w:category><w:guid w:val="{00000000-0000-0000-0000-000000000001}"/>'
        "</w:docPartPr><w:docPartBody>"
        + p("Glossaryonly")
        + "</w:docPartBody></w:docPart></w:docParts>"
        "</w:glossaryDocument>"
    )
    return write_docx(
        doc(p("Maintext")),
        {"word/glossary/document.xml": gl},
        [("rIdG", "glossaryDocument", "glossary/document.xml", False)],
        {"/word/glossary/document.xml": f"{CT_W}.document.glossary+xml"},
    )


@case(
    "breaks_symbols",
    "tabs/line breaks separate words; Wingdings checkbox symbol; no-break hyphen",
    [
        {"absent": "ColoneColtwo"},
        {"absent": "LineaLineb"},
        {"any": ["☒", "🗹", "☑", "✔", "✓", "⊠"]},
        {"any": ["self-made", "self\u2011made"]},
        {"contains": "Checkeditem"},
    ],
)
def _breaks():
    body = (
        p("", runs="<w:r><w:t>Colone</w:t><w:tab/><w:t>Coltwo</w:t></w:r>")
        + p("", runs="<w:r><w:t>Linea</w:t><w:br/><w:t>Lineb</w:t></w:r>")
        + p("", runs='<w:r><w:sym w:font="Wingdings" w:char="F0FE"/></w:r>' + r(" Checkeditem"))
        + p("", runs="<w:r><w:t>self</w:t><w:noBreakHyphen/><w:t>made</w:t></w:r>")
    )
    return write_docx(doc(body))


@case(
    "hidden_text",
    "policy: run with w:vanish, directly or through its character or paragraph style, is not "
    "visible in Word, so it is dropped",
    [
        {"absent": "Hiddentext"},
        {"contains": "Visibletext"},
        {"absent": "Charstylehidden"},
        {"absent": "Parastylehidden"},
        {"contains": "Overrideshown"},
        {"contains": "Parastyleshown"},
    ],
    kind="policy",
)
def _hidden():
    hidden_styles = STYLES.replace(
        "</w:styles>",
        '<w:style w:type="character" w:styleId="HiddenChar"><w:name w:val="Hidden Char"/>'
        "<w:rPr><w:vanish/></w:rPr></w:style>"
        '<w:style w:type="paragraph" w:styleId="HiddenPara"><w:name w:val="Hidden Para"/>'
        '<w:basedOn w:val="Normal"/><w:rPr><w:vanish/></w:rPr></w:style></w:styles>',
    )
    char_style = '<w:rStyle w:val="HiddenChar"/>'
    body = (
        p("", runs=r("Visibletext ") + r("Hiddentext", "<w:vanish/>"))
        + p("", runs=r("Charstylehidden", char_style) + r(" Shownafter"))
        + p("", runs=r("Overrideshown", char_style + '<w:vanish w:val="0"/>'))
        + p("", style="HiddenPara", runs=r("Parastylehidden"))
        + p("", style="HiddenPara", runs=r("Parastyleshown", '<w:vanish w:val="0"/>'))
    )
    return write_docx(doc(body), {"word/styles.xml": hidden_styles})


@case(
    "hidden_style_toggle",
    "policy: w:vanish is a toggle across style levels (ECMA-376 17.7.3): the first value along "
    "a basedOn chain wins, and the paragraph and character style values combine by XOR",
    [
        {"absent": "Charfalsestillhidden"},
        {"contains": "Bothtogglesshown"},
        {"contains": "Basedonfalseshown"},
        {"contains": "Charonlyshownafter"},
        {"absent": "Charonlyhidden"},
    ],
    kind="policy",
)
def _hidden_style_toggle():
    styles = STYLES.replace(
        "</w:styles>",
        '<w:style w:type="character" w:styleId="HiddenChar"><w:name w:val="Hidden Char"/>'
        "<w:rPr><w:vanish/></w:rPr></w:style>"
        '<w:style w:type="character" w:styleId="ShownChar"><w:name w:val="Shown Char"/>'
        '<w:rPr><w:vanish w:val="0"/></w:rPr></w:style>'
        '<w:style w:type="paragraph" w:styleId="HiddenPara"><w:name w:val="Hidden Para"/>'
        '<w:basedOn w:val="Normal"/><w:rPr><w:vanish/></w:rPr></w:style>'
        '<w:style w:type="paragraph" w:styleId="ShownChild"><w:name w:val="Shown Child"/>'
        '<w:basedOn w:val="HiddenPara"/><w:rPr><w:vanish w:val="0"/></w:rPr></w:style>'
        "</w:styles>",
    )
    body = (
        p("", style="HiddenPara", runs=r("Charfalsestillhidden", '<w:rStyle w:val="ShownChar"/>'))
        + p("", style="HiddenPara", runs=r("Bothtogglesshown", '<w:rStyle w:val="HiddenChar"/>'))
        + p("", style="ShownChild", runs=r("Basedonfalseshown"))
        + p(
            "",
            runs=r("Charonlyhidden", '<w:rStyle w:val="HiddenChar"/>') + r(" Charonlyshownafter"),
        )
    )
    return write_docx(doc(body), {"word/styles.xml": styles})


@case("math", "OMML equation text kept", [{"contains": "Eqvar"}, {"contains": "Aftermath"}])
def _math():
    body = (
        "<w:p><m:oMathPara><m:oMath><m:r><m:t>Eqvar</m:t></m:r><m:r><m:t>=2</m:t></m:r></m:oMath></m:oMathPara></w:p>"
        + p("Aftermath")
    )
    return write_docx(doc(body))


@case(
    "markdown_escapes",
    "plain paragraphs that start like markdown blocks stay paragraphs, without a visible backslash",
    [
        {"contains": "Manualnum"},
        {"contains": "Parenlead"},
        {"contains": "Hashlead"},
        {"contains": "Breakhash"},
        {"absent": "\\1"},
        {"absent": "\\2"},
    ],
)
def _markdown_escapes():
    after_break = p("", runs=r("Breaklead") + "<w:r><w:br/></w:r>" + r("# Breakhash"))
    return write_docx(doc(p("1. Manualnum") + p("2) Parenlead") + p("# Hashlead") + after_break))


CORE_PREFIX = {"title": "dc", "subject": "dc", "keywords": "cp", "category": "cp"}


def doc_props(core=None, app=None):
    """docProps/core.xml and docProps/app.xml parts holding the given properties."""
    decl = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    parts = {}
    if core:
        inner = "".join(
            f"<{CORE_PREFIX[k]}:{k}>{v}</{CORE_PREFIX[k]}:{k}>" for k, v in core.items()
        )
        parts["docProps/core.xml"] = (
            decl
            + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            + 'xmlns:dc="http://purl.org/dc/elements/1.1/">'
            + inner
            + "</cp:coreProperties>"
        )
    if app:
        inner = "".join(f"<{k}>{v}</{k}>" for k, v in app.items())
        parts["docProps/app.xml"] = (
            decl
            + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">'
            + inner
            + "</Properties>"
        )
    return parts


def long_report():
    """A report with document properties, too long for the catalog record to hold whole, so
    every section of the record is used."""
    blocks = []
    for n in range(1, 13):
        blocks.append(p(f"Sectionhead{n}", "Heading1"))
        blocks.append(p(f"Sectionlead{n} explains the findings of this part in plain words."))
        blocks.append(p("Filler paragraph with more detail about the work. " * 4))
    rows = [
        tr([tc("Item"), tc("Amount"), tc("Owner")]),
        tr([tc("Rowone"), tc("12"), tc("Team")]),
    ]
    body = (
        p("Reporttitle", "Title")
        + "".join(blocks[:6])
        + tbl(rows, 3)
        + "".join(blocks[6:])
        + p("Signedby Closingname")
    )
    sect = '<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/><w:footerReference w:type="default" r:id="rIdF"/></w:sectPr>'
    parts = {
        "word/header1.xml": story("hdr", p("Letterheadname Example Agency")),
        "word/footer1.xml": story("ftr", p("Footerline")),
        **doc_props(
            core={"title": "Metatitle Annual Report", "subject": "Metasubject"},
            app={"Company": "Metacompany", "Template": "Templates\\Report.dotx", "Pages": "3"},
        ),
    }
    rels = [("rIdH", "header", "header1.xml", False), ("rIdF", "footer", "footer1.xml", False)]
    ov = {
        "/word/header1.xml": f"{CT_W}.header+xml",
        "/word/footer1.xml": f"{CT_W}.footer+xml",
    }
    return write_docx(doc(body, sect=sect), parts, rels, ov)


UNESCAPE = re.compile(r"\\([\\`*_{}\[\]()#+\-.!|<>~])")
LIST_LEAD = re.compile(
    r"^\s*(?:[-*+•▪◦]\s+|\d+[.)]\s+|\(?[a-zA-Z0-9]{1,4}[.)]\s+|Article\s+[IVX\d]+\s+)"
)


def normalize(text):
    text = UNESCAPE.sub(r"\1", text)
    return re.sub(r"[ \t ]+", " ", text)


def check(chk, text):
    norm = normalize(text)
    flat = re.sub(r"\s+", " ", norm)
    if "contains" in chk:
        return chk["contains"] in flat
    if "any" in chk:
        return any(x in flat for x in chk["any"])
    if "absent" in chk:
        return chk["absent"] not in flat
    if "count" in chk:
        return len(re.findall(re.escape(chk["count"]) + r"(?![a-z])", flat)) == chk["n"]
    if "order" in chk:
        pos = []
        for m in chk["order"]:
            i = flat.find(m)
            if i < 0:
                return False
            pos.append(i)
        return pos == sorted(pos)
    lines = norm.splitlines()
    if "md_heading" in chk:
        hashes = "#" * chk["level"]
        pat = re.compile(rf"^\s*{hashes}\s+.*{re.escape(chk['md_heading'])}")
        return any(pat.search(line) for line in lines)
    if "md_list" in chk:
        for line in lines:
            if chk["md_list"] in line and LIST_LEAD.match(line):
                if "label" not in chk:
                    return True
                before = line[: line.index(chk["md_list"])]
                if re.search(r"(^|[\s(])" + re.escape(chk["label"]) + r"[.)\s]", before + " "):
                    return True
        return False
    raise ValueError(chk)


def evaluate(expect, text):
    results = [check(c, text) for c in expect["checks"]]
    return all(results), results
