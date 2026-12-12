"""OOXML front-end: package -> typed document IR (plain dicts, JSON-serialisable).

IR blocks:
  {"t": "p", "text", "style", "h", "hsrc", "list": {"num","lvl","label","fmt"}, "toc", "sect", ...}
  {"t": "table", "rows": [{"cells": [{"blocks", "span", "vm"}], "hdr"}], "cols", "depth"}
  {"t": "textbox", "blocks"}            (emitted right after the paragraph holding its anchor)
Stories: body, headers/footers (by part), footnotes, endnotes, comments. Sections carry their
header/footer references with inheritance resolved.
"""

import collections
import io
import re
from typing import Any

from lxml import etree

from .package import Deadline, Package, PackageError, R, W
from .styles import Numbering, Styles, ival, num, on

WN = f"{{{W}}}"
RN = f"{{{R}}}"
VAL = f"{WN}val"
MC = "{http://schemas.openxmlformats.org/markup-compatibility/2006}"
M = "{http://schemas.openxmlformats.org/officeDocument/2006/math}"
A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
WP = "{http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing}"
V = "{urn:schemas-microsoft-com:vml}"
W14 = "{http://schemas.microsoft.com/office/word/2010/wordml}"
C_CHART = "{http://schemas.openxmlformats.org/drawingml/2006/chart}chart"
DGM_REL = "{http://schemas.openxmlformats.org/drawingml/2006/diagram}relIds"

T_P, T_TBL, T_SDT, T_R, T_T = f"{WN}p", f"{WN}tbl", f"{WN}sdt", f"{WN}r", f"{WN}t"
TXBX = f"{WN}txbxContent"

SYMBOL_MAP = {
    0xF0A8: "☐",
    0xF06F: "☐",
    0xF071: "☐",
    0xF0FE: "☒",
    0xF0FD: "☒",
    0xF078: "☒",
    0xF0FC: "✓",
    0xF0FB: "✗",
    0xF0B7: "•",
    0xF0A7: "▪",
    0xF09F: "•",
    0xF0D8: "➢",
    0xF076: "❖",
    0xF0E0: "→",
    0xF0E8: "➔",
    0xF0A1: "○",
    0xF0B0: "°",
    0xF0B1: "±",
    0xF0B4: "×",
    0xF0B8: "÷",
    0xF0A3: "≤",
    0xF0B3: "≥",
    0xF0B9: "≠",
    0xF0AE: "→",
    0xF0DE: "⇒",
    0xF0D3: "©",
    0xF0D2: "®",
    0xF0E2: "®",
    0xF0E3: "©",
    0xF0A5: "∞",
    0xF0D6: "√",
    0xF0E5: "∑",
    0xF0F2: "∫",
    0xF06C: "●",
    0xF06E: "■",
    0xF0AB: "★",
    0xF028: "☎",
    0xF02A: "✉",
    0xF03A: "□",
    0xF0A0: " ",
}
GREEK = "ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ"
GREEK_L = "αβχδεφγηιϕκλμνοπθρστυϖωξψζ"


def sym_char(code, font):
    if code in SYMBOL_MAP:
        return SYMBOL_MAP[code]
    low = code - 0xF000 if code >= 0xF000 else code
    if font and font.lower() == "symbol":
        if 0x41 <= low <= 0x5A:
            return GREEK[low - 0x41]
        if 0x61 <= low <= 0x7A:
            return GREEK_L[low - 0x61]
    if code >= 0xF000:
        return (
            chr(low)
            if 0x20 < low < 0x7F
            and (font or "").lower() not in ("wingdings", "wingdings 2", "wingdings 3", "webdings")
            else "•"
        )
    return chr(code)


def bullet_glyph(text):
    if not text:
        return "•"
    c = ord(text[0])
    if c >= 0xF000:
        return SYMBOL_MAP.get(c, "•")
    if text in ("o", "§", "ü", "Ø", "q", "n", "l", "v", "Ÿ", "·", "ð", "-"):
        return {"o": "◦", "-": "-", "·": "•"}.get(text, "•")
    return text


class Stats:
    def __init__(self):
        self.c = collections.Counter()
        self.fields = collections.Counter()
        self.sdt = collections.Counter()
        self.altchunks = collections.Counter()
        self.sdt_tags = collections.Counter()

    def to_dict(self):
        d: dict[str, Any] = dict(self.c)
        d["fields"] = dict(self.fields)
        d["sdt_types"] = dict(self.sdt)
        d["sdt_tags"] = dict(self.sdt_tags.most_common(20))
        d["altchunks"] = dict(self.altchunks)
        return d


class Field:
    __slots__ = ("instr", "phase", "kind", "ff")

    def __init__(self, ff):
        self.instr = []
        self.phase = "instr"
        self.kind = None
        self.ff = ff


class Story:
    """Mutable walk state for one story (body, a header, a note...)."""

    def __init__(self, name):
        self.name = name
        self.fields = []
        self.section = 0
        self.page = 0

    def suppressed(self):
        return any(f.phase == "instr" for f in self.fields)

    def in_field(self, kind):
        return any(f.kind == kind and f.phase == "result" for f in self.fields)


class Para:
    __slots__ = (
        "pieces",
        "boxes",
        "notes",
        "marks",
        "bold_chars",
        "chars",
        "max_sz",
        "page_break",
        "rendered_break",
        "images",
        "style_bold",
        "style_hidden",
    )

    def __init__(self):
        self.pieces = []
        self.boxes = []
        self.notes = []
        self.marks = []
        self.bold_chars = 0
        self.chars = 0
        self.max_sz = 0
        self.page_break = False
        self.rendered_break = False
        self.images = 0
        self.style_bold = None
        self.style_hidden = None


STRAY_RUN_CONTENT = {
    f"{WN}{t}"
    for t in (
        "t",
        "br",
        "tab",
        "cr",
        "sym",
        "noBreakHyphen",
        "fldChar",
        "instrText",
        "drawing",
        "pict",
        "footnoteReference",
        "endnoteReference",
    )
}
FIELD_WORD = re.compile(r"^\s*([A-Za-z]+)")


class Compiler:
    def __init__(self, pkg, depth=0, deadline=None):
        self.pkg = pkg
        self.depth = depth
        self.deadline = deadline or Deadline(None)
        self.stats = Stats()
        self.main = pkg.main_part()
        self.main_rels = {
            rid: (kind, target, ext) for kind, target, ext, rid in pkg.rels(self.main)
        }
        self.styles = Styles(self._opt_part("styles"))
        self.numbering = Numbering(self._opt_part("numbering"), self.styles)
        self.settings = self._opt_part("settings")
        self.note_numbers = {"footnote": {}, "endnote": {}}
        self.note_counter = {"footnote": 0, "endnote": 0}
        self.image_alts = []

    def _opt_part(self, kind):
        for k, target, ext in self.main_rels.values():
            if k == kind and not ext and self.pkg.exists(target):
                try:
                    return self.pkg.xml(target)
                except PackageError:
                    return None
        return None

    def blocks(self, container, story, out=None, sdt=None):
        out = [] if out is None else out
        start = max(len(out) - 1, 0)
        for el in container:
            self.deadline.check()
            tag = el.tag
            if not isinstance(tag, str):
                continue
            if tag == T_P:
                self.paragraph(el, story, out, sdt)
            elif tag == T_TBL:
                out.append(self.table(el, story))
            elif tag == T_SDT:
                inner = self.sdt_props(el)
                c = el.find(f"{WN}sdtContent")
                if c is not None:
                    self.blocks(c, story, out, sdt=inner or sdt)
            elif tag in (f"{WN}customXml", f"{WN}ins", f"{WN}moveTo", f"{WN}smartTag"):
                self.blocks(el, story, out, sdt)
            elif tag in (f"{WN}del", f"{WN}moveFrom"):
                self.stats.c["del_blocks"] += 1
            elif tag == f"{WN}altChunk":
                for b in self.altchunk(el):
                    b["sect"] = story.section
                    out.append(b)
            elif tag == f"{MC}AlternateContent":
                ch = self.choose(el)
                if ch is not None:
                    self.blocks(ch, story, out, sdt)
            elif tag == f"{WN}sectPr":
                pass
            elif tag == f"{M}oMathPara":
                txt = self.math_text(el)
                if txt:
                    out.append({"t": "p", "text": txt, "math": True})
        self._merge_deleted_marks(out, start)
        return out

    @staticmethod
    def _merge_deleted_marks(out, start):
        """Join each paragraph whose mark was deleted to the paragraph after it, from out[start]
        on. Earlier blocks are left to the enclosing call, which covers them."""
        kept = []
        pending: dict[str, Any] | None = None
        texts = []
        length = 0
        notes = []
        marks = []

        def finish(b):
            b["text"] = "".join(texts)
            b.pop("notes", None)
            b.pop("marks", None)
            if notes:
                b["notes"] = list(notes)
            if marks:
                b["marks"] = list(marks)

        for b in out[start:]:
            is_p = b.get("t") == "p"
            joined = False
            if pending is not None:
                if is_p:
                    for k in ("h", "hsrc", "list", "style"):
                        if k in pending and k not in b:
                            b[k] = pending[k]
                    texts.append(b["text"])
                    notes.extend(b.get("notes", []))
                    marks.extend([s + length, e + length] for s, e in b.get("marks", []))
                    length += len(b["text"])
                    joined = True
                else:
                    finish(pending)
                    kept.append(pending)
                pending = None
            if is_p and not joined:
                texts = [b["text"]]
                length = len(b["text"])
                notes = list(b.get("notes", []))
                marks = list(b.get("marks", []))
            if is_p and b.pop("_delmark", False):
                pending = b
                continue
            if joined:
                finish(b)
            kept.append(b)
        if pending is not None:
            finish(pending)
            kept.append(pending)
        out[start:] = kept

    def sdt_props(self, el):
        pr = el.find(f"{WN}sdtPr")
        self.stats.c["sdt"] += 1
        kind = "richText"
        tag = alias = None
        if pr is not None:
            for ch in pr:
                if not isinstance(ch.tag, str):
                    continue
                ln = etree.QName(ch).localname
                if ln in (
                    "text",
                    "date",
                    "dropDownList",
                    "comboBox",
                    "picture",
                    "docPartObj",
                    "docPartList",
                    "group",
                    "citation",
                    "bibliography",
                    "equation",
                    "richText",
                    "checkbox",
                    "repeatingSection",
                    "repeatingSectionItem",
                    "dataBinding",
                ):
                    if ln == "docPartObj":
                        g = ch.find(f"{WN}docPartGallery")
                        kind = "docPart:" + (g.get(VAL) if g is not None else "?")
                    elif ln != "dataBinding":
                        kind = ln
                    else:
                        self.stats.c["sdt_bound"] += 1
                elif ln == "tag":
                    tag = ch.get(VAL)
                elif ln == "alias":
                    alias = ch.get(VAL)
                elif ln == "showingPlcHdr":
                    self.stats.c["sdt_placeholder"] += 1
        self.stats.sdt[kind] += 1
        label = alias or tag
        if label:
            self.stats.sdt_tags[label[:40]] += 1
        return {"kind": kind, "tag": (alias or tag or "")[:60]}

    @staticmethod
    def choose(ac):
        ch = ac.find(f"{MC}Choice")
        if ch is not None:
            return ch
        return ac.find(f"{MC}Fallback")

    def paragraph(self, p, story, out, sdt):
        ppr = p.find(f"{WN}pPr")
        style = numid = None
        ilvl = None
        outline = None
        rtl = False
        delmark = False
        sect = None
        page_break_before = False
        if ppr is not None:
            ps = ppr.find(f"{WN}pStyle")
            style = ps.get(VAL) if ps is not None else None
            npr = ppr.find(f"{WN}numPr")
            if npr is not None:
                ne = npr.find(f"{WN}numId")
                numid = ne.get(VAL) if ne is not None else None
                ilvl = ival(npr.find(f"{WN}ilvl"), None)
            outline = ival(ppr.find(f"{WN}outlineLvl"))
            rtl = bool(on(ppr.find(f"{WN}bidi")))
            rpr = ppr.find(f"{WN}rPr")
            if rpr is not None:
                if rpr.find(f"{WN}del") is not None or rpr.find(f"{WN}moveFrom") is not None:
                    delmark = True
                    self.stats.c["del_para_marks"] += 1
                if rpr.find(f"{WN}ins") is not None:
                    self.stats.c["ins_para_marks"] += 1
            if ppr.find(f"{WN}pPrChange") is not None:
                self.stats.c["fmt_changes"] += 1
            sect = ppr.find(f"{WN}sectPr")
            page_break_before = bool(on(ppr.find(f"{WN}pageBreakBefore")))
        if style is None:
            style = self.styles.default_para
        if numid is None:
            numid = self.styles.prop(style, "num")
            if ilvl is None:
                ilvl = self.styles.prop(style, "ilvl")
        if ilvl is None and numid not in (None, "0"):
            ilvl = self.numbering.level_for_style(numid, self.styles.chain(style))
        if ilvl is None:
            ilvl = 0
        para = Para()
        para.style_bold = self.styles.prop(style, "b")
        para.style_hidden = self.styles.prop(style, "vanish")
        self.inline(p, story, para)
        if not para.max_sz:
            para.max_sz = self.styles.prop(style, "sz") or 0
        text = "".join(para.pieces)
        block: dict[str, Any] = {"t": "p", "text": text}
        sname = self.styles.name(style) if style else None
        if sname:
            block["style"] = sname
        kind, level = self.styles.classify(style)
        if outline is not None and 0 <= outline <= 8:
            kind, level = (
                ("heading", outline + 1) if kind not in ("title", "subtitle") else (kind, level)
            )
            block["hsrc"] = "outline"
        if kind in ("heading", "title", "subtitle") and text.strip():
            block["h"] = level
            block.setdefault("hsrc", kind if kind != "heading" else "style")
            self.stats.c["headings"] += 1
        elif kind == "toc" or story.in_field("TOC"):
            block["toc"] = True
        if story.in_field("TOC"):
            block["toc"] = True
            block.pop("h", None)
        if (
            numid not in (None, "0")
            and text.strip() != ""
            or (numid not in (None, "0") and para.boxes)
        ):
            label, fmt = self.numbering.next_label(numid, ilvl, story.name)
            if label is not None:
                if fmt == "bullet":
                    lv = self.numbering.level(numid, ilvl)
                    label = bullet_glyph(lv["text"] if lv else None)
                block["list"] = {"num": numid, "lvl": ilvl, "label": label, "fmt": fmt}
                self.stats.c["list_items"] += 1
        elif numid not in (None, "0"):
            self.numbering.next_label(numid, ilvl, story.name)
        if rtl:
            block["rtl"] = True
            self.stats.c["rtl_paragraphs"] += 1
        if sdt:
            block["sdt"] = sdt["kind"] + (":" + sdt["tag"] if sdt["tag"] else "")
        if para.notes:
            block["notes"] = para.notes
        if para.marks:
            block["marks"] = mark_spans(para.pieces, para.marks)
        if para.chars and para.bold_chars >= para.chars:
            block["bold"] = True
        if para.max_sz:
            block["sz"] = para.max_sz
        if para.images:
            block["img"] = para.images
        if page_break_before or para.page_break:
            block["pb"] = True
        if para.rendered_break:
            block["lrpb"] = True
        if delmark:
            block["_delmark"] = True
        block["sect"] = story.section
        self.stats.c["paragraphs"] += 1
        out.append(block)
        for box in para.boxes:
            out.append({"t": "textbox", "blocks": box, "sect": story.section})
        if sect is not None:
            story.section += 1

    def inline(self, el, story, para):
        for ch in el:
            self.deadline.check()
            tag = ch.tag
            if not isinstance(tag, str):
                continue
            if tag == T_R:
                self.run(ch, story, para)
            elif tag in (f"{WN}ins", f"{WN}moveTo"):
                self.stats.c["ins" if tag.endswith("ins") else "move_to"] += 1
                self.inline(ch, story, para)
            elif tag in (f"{WN}del", f"{WN}moveFrom"):
                self.stats.c["del" if tag.endswith("del") else "move_from"] += 1
                for t in ch.iter(f"{WN}delText", T_T):
                    self.stats.c["deleted_chars"] += len(t.text or "")
            elif tag == f"{WN}hyperlink":
                self.inline(ch, story, para)
                self.stats.c["hyperlinks"] += 1
            elif tag == f"{WN}fldSimple":
                instr = ch.get(f"{WN}instr", "")
                m = FIELD_WORD.match(instr)
                kind = m.group(1).upper() if m else "?"
                self.stats.fields[kind] += 1
                self.inline(ch, story, para)
            elif tag == T_SDT:
                self.sdt_props(ch)
                c = ch.find(f"{WN}sdtContent")
                if c is not None:
                    self.inline(c, story, para)
            elif tag in (
                f"{WN}smartTag",
                f"{WN}customXml",
                f"{WN}bdo",
                f"{WN}dir",
                f"{WN}sdtContent",
            ):
                self.inline(ch, story, para)
            elif tag == f"{M}oMath" or tag == f"{M}oMathPara":
                self.stats.c["equations"] += 1
                if not story.suppressed():
                    para.pieces.append(self.math_text(ch))
            elif tag == f"{MC}AlternateContent":
                c = self.choose(ch)
                if c is not None:
                    self.inline(c, story, para)
            elif tag == f"{WN}subDoc":
                self.stats.c["subdocs"] += 1
            elif tag == f"{WN}pPr":
                continue
            elif tag in STRAY_RUN_CONTENT:
                self.run_items([ch], story, para, para.style_bold)

    def run(self, r, story, para):
        rpr = r.find(f"{WN}rPr")
        bold = None
        sz = None
        hidden = None
        char_hidden = None
        if rpr is not None:
            bold = on(rpr.find(f"{WN}b"))
            sz = ival(rpr.find(f"{WN}sz"))
            hidden = on(rpr.find(f"{WN}vanish"))
            rs = rpr.find(f"{WN}rStyle")
            if rs is not None:
                if bold is None:
                    bold = self.styles.prop(rs.get(VAL), "b")
                if sz is None:
                    sz = self.styles.prop(rs.get(VAL), "sz")
                char_hidden = self.styles.prop(rs.get(VAL), "vanish")
            if rpr.find(f"{WN}rPrChange") is not None:
                self.stats.c["fmt_changes"] += 1
        if bold is None:
            bold = para.style_bold
        if hidden is None:
            hidden = bool(para.style_hidden) != bool(char_hidden)
        self.run_items(r, story, para, bold, sz, bool(hidden))

    def run_items(self, items, story, para, bold=None, sz=None, hidden=False):
        for ch in items:
            self.deadline.check()
            tag = ch.tag
            if not isinstance(tag, str):
                continue
            if tag == T_T:
                txt = ch.text
                if not txt:
                    continue
                if hidden:
                    self.stats.c["hidden_chars"] += len(txt)
                    continue
                if story.suppressed():
                    continue
                para.pieces.append(txt)
                n = len(txt.strip())
                para.chars += n
                if bold:
                    para.bold_chars += n
                if sz:
                    para.max_sz = max(para.max_sz, sz)
            elif tag == f"{WN}instrText":
                if story.fields and story.fields[-1].phase == "instr":
                    story.fields[-1].instr.append(ch.text or "")
            elif tag == f"{WN}fldChar":
                self.fldchar(ch, story, para)
            elif tag == f"{WN}tab" or tag == f"{WN}ptab":
                if not story.suppressed() and not hidden:
                    para.pieces.append("\t")
            elif tag == f"{WN}br":
                if story.suppressed() or hidden:
                    continue
                typ = ch.get(f"{WN}type")
                if typ == "page":
                    para.page_break = True
                    self.stats.c["page_breaks"] += 1
                    para.pieces.append("\n")
                elif typ == "column":
                    para.pieces.append("\n")
                else:
                    para.pieces.append("\n")
            elif tag == f"{WN}cr":
                if not story.suppressed() and not hidden:
                    para.pieces.append("\n")
            elif tag == f"{WN}noBreakHyphen":
                if not story.suppressed() and not hidden:
                    para.pieces.append("-")
            elif tag == f"{WN}sym":
                if story.suppressed() or hidden:
                    continue
                try:
                    code = int(ch.get(f"{WN}char", "0"), 16)
                except ValueError:
                    continue
                if code < 0:
                    continue
                self.stats.c["symbols"] += 1
                para.pieces.append(sym_char(code, ch.get(f"{WN}font")))
            elif tag == f"{WN}lastRenderedPageBreak":
                para.rendered_break = True
                self.stats.c["rendered_page_breaks"] += 1
            elif tag in (f"{WN}footnoteReference", f"{WN}endnoteReference"):
                if hidden:
                    continue
                kind = "footnote" if "foot" in tag else "endnote"
                nid = ch.get(f"{WN}id")
                if on(ch.find(f"{WN}customMarkFollows")) or ch.get(f"{WN}customMarkFollows") in (
                    "1",
                    "true",
                ):
                    self.note_numbers[kind][nid] = "*"
                    para.notes.append([kind, nid])
                    continue
                self.note_counter[kind] += 1
                num = self.note_counter[kind]
                self.note_numbers[kind][nid] = num
                para.notes.append([kind, nid])
                para.marks.append(len(para.pieces))
                para.pieces.append(f"[{'' if kind == 'footnote' else 'e'}{num}]")
            elif tag in (f"{WN}drawing", f"{WN}pict", f"{WN}object", f"{MC}AlternateContent"):
                self.graphic(ch, story, para, hidden)
            elif tag == f"{WN}ruby":
                base = ch.find(f"{WN}rubyBase")
                if base is not None:
                    self.inline(base, story, para)
            elif tag == f"{WN}delText":
                self.stats.c["deleted_chars"] += len(ch.text or "")
            elif tag == f"{WN}softHyphen":
                if not story.suppressed() and not hidden:
                    para.pieces.append("\u00ad")
            elif tag == f"{WN}contentPart":
                self.stats.c["ink"] += 1

    def fldchar(self, ch, story, para):
        typ = ch.get(f"{WN}fldCharType")
        if typ == "begin":
            story.fields.append(Field(ch.find(f"{WN}ffData")))
        elif typ == "separate":
            if story.fields:
                f = story.fields[-1]
                self._close_instr(f)
        elif typ == "end":
            if not story.fields:
                return
            f = story.fields.pop()
            self._close_instr(f)
            if f.kind == "FORMCHECKBOX" and f.ff is not None and not story.suppressed():
                cb = f.ff.find(f"{WN}checkBox")
                checked = False
                if cb is not None:
                    c = cb.find(f"{WN}checked")
                    d = cb.find(f"{WN}default")
                    checked = bool(on(c)) if c is not None else bool(ival(d, 0))
                para.pieces.append("☒" if checked else "☐")

    def _close_instr(self, f):
        if f.phase != "instr":
            return
        f.phase = "result"
        instr = "".join(f.instr)
        m = FIELD_WORD.match(instr)
        f.kind = m.group(1).upper() if m else "?"
        self.stats.fields[f.kind] += 1
        if f.kind in ("FORMTEXT", "FORMCHECKBOX", "FORMDROPDOWN"):
            self.stats.c["form_fields"] += 1

    def graphic(self, el, story, para, hidden=False):
        tags = collections.Counter()
        for node in self._chosen(el):
            tags[node.tag] += 1
            if node.tag == f"{WP}docPr":
                alt = (node.get("descr") or node.get("title") or "").strip()
                if alt and len(self.image_alts) < 50:
                    self.image_alts.append(alt[:200])
        nimg = tags[f"{A}blip"] + tags[f"{V}imagedata"]
        if nimg:
            self.stats.c["images"] += nimg
            if not hidden:
                para.images += nimg
        if tags[C_CHART]:
            self.stats.c["charts"] += 1
        if tags[DGM_REL]:
            self.stats.c["smartart"] += 1
        if el.tag == f"{WN}object":
            self.stats.c["ole_objects"] += 1
        if story.suppressed() or hidden:
            return
        for tb in self._textboxes(el):
            self.stats.c["textboxes"] += 1
            sub = Story(story.name + "/txbx")
            sub.section = story.section
            blocks = self.blocks(tb, sub)
            if blocks:
                para.boxes.append(blocks)

    def _chosen(self, el):
        stack = [el]
        while stack:
            node = stack.pop()
            yield node
            if node.tag == f"{MC}AlternateContent":
                c = self.choose(node)
                if c is not None:
                    stack.append(c)
                continue
            stack.extend(reversed([ch for ch in node if isinstance(ch.tag, str)]))

    def _textboxes(self, el):
        out = []
        stack = [el]
        while stack:
            node = stack.pop()
            for ch in node:
                if not isinstance(ch.tag, str):
                    continue
                if ch.tag == TXBX:
                    out.append(ch)
                elif ch.tag == f"{MC}AlternateContent":
                    c = self.choose(ch)
                    if c is not None:
                        stack.append(c)
                elif ch.tag == f"{MC}Fallback":
                    continue
                else:
                    stack.append(ch)
        return out

    @staticmethod
    def math_text(el):
        return "".join(t.text or "" for t in el.iter(f"{M}t"))

    def table(self, tbl, story, depth=0):
        self.stats.c["tables"] += 1
        if depth or story.name.endswith("/cell"):
            self.stats.c["nested_tables"] += 1
        grid = tbl.find(f"{WN}tblGrid")
        cols = len(grid.findall(f"{WN}gridCol")) if grid is not None else 0
        rows = []
        for tr in self._rows(tbl):
            trpr = tr.find(f"{WN}trPr")
            hdr = False
            before = after = 0
            if trpr is not None:
                if trpr.find(f"{WN}del") is not None:
                    self.stats.c["del_rows"] += 1
                    continue
                hdr = bool(on(trpr.find(f"{WN}tblHeader")))
                before = ival(trpr.find(f"{WN}gridBefore"), 0) or 0
                after = ival(trpr.find(f"{WN}gridAfter"), 0) or 0
            cells = []
            for tc in self._cells(tr):
                tcpr = tc.find(f"{WN}tcPr")
                span = 1
                vm = None
                if tcpr is not None:
                    span = max(1, ival(tcpr.find(f"{WN}gridSpan"), 1) or 1)
                    vme = tcpr.find(f"{WN}vMerge")
                    if vme is not None:
                        vm = "restart" if vme.get(VAL) == "restart" else "continue"
                    hm = tcpr.find(f"{WN}hMerge")
                    if hm is not None and hm.get(VAL) != "restart":
                        vm = vm or "hcontinue"
                sub = Story(story.name + "/cell")
                sub.fields = story.fields
                sub.section = story.section
                blocks = self.blocks(tc, sub)
                cell: dict[str, Any] = {"blocks": blocks}
                if span > 1:
                    cell["span"] = span
                    self.stats.c["merged_h"] += 1
                if vm:
                    cell["vm"] = vm
                    if vm == "continue":
                        self.stats.c["merged_v"] += 1
                cells.append(cell)
            self.stats.c["table_cells"] += len(cells)
            row: dict[str, Any] = {"cells": cells}
            if hdr:
                row["hdr"] = True
            if before:
                row["before"] = before
            if after:
                row["after"] = after
            rows.append(row)
            self.stats.c["table_rows"] += 1
        ncols = max(
            [cols]
            + [
                sum(c.get("span", 1) for c in r["cells"]) + r.get("before", 0) + r.get("after", 0)
                for r in rows
            ]
            or [0]
        )
        return {"t": "table", "rows": rows, "cols": ncols, "sect": story.section}

    def _rows(self, tbl):
        for ch in tbl:
            if ch.tag == f"{WN}tr":
                yield ch
            elif ch.tag in (T_SDT, f"{WN}customXml", f"{WN}ins", f"{WN}moveTo"):
                if ch.tag == T_SDT:
                    self.sdt_props(ch)
                inner = ch.find(f"{WN}sdtContent") if ch.tag == T_SDT else ch
                if inner is not None:
                    yield from self._rows(inner)

    def _cells(self, tr):
        for ch in tr:
            if ch.tag == f"{WN}tc":
                yield ch
            elif ch.tag in (T_SDT, f"{WN}customXml", f"{WN}ins", f"{WN}moveTo"):
                if ch.tag == T_SDT:
                    self.sdt_props(ch)
                inner = ch.find(f"{WN}sdtContent") if ch.tag == T_SDT else ch
                if inner is not None:
                    yield from self._cells(inner)

    def altchunk(self, el):
        rid = el.get(f"{RN}id")
        rel = self.main_rels.get(rid)
        if not rel or rel[2] or not self.pkg.exists(rel[1]):
            self.stats.altchunks["missing"] += 1
            return []
        target = rel[1]
        ct = self.pkg.content_type(target).lower()
        ext = target.rsplit(".", 1)[-1].lower()
        try:
            data = self.pkg.read(target)
        except PackageError:
            self.stats.altchunks["too_large"] += 1
            return []
        if "html" in ct or ext in ("htm", "html", "xhtml"):
            self.stats.altchunks["html"] += 1
            return html_blocks(data)
        if "wordprocessingml.document" in ct or ext in ("docx", "docm", "dotx"):
            self.stats.altchunks["docx"] += 1
            if self.depth >= 2:
                return []
            try:
                sub = compile_package(
                    Package(io.BytesIO(data), parent=self.pkg),
                    depth=self.depth + 1,
                    deadline=self.deadline,
                )
                return sub["body"]
            except Exception:
                self.deadline.check()
                self.pkg.check_budget()
                self.stats.altchunks["docx_error"] += 1
                return []
        if "rtf" in ct or ext == "rtf":
            self.stats.altchunks["rtf"] += 1
            return [{"t": "p", "text": line} for line in rtf_text(data).split("\n") if line.strip()]
        if "text/plain" in ct or ext == "txt":
            self.stats.altchunks["txt"] += 1
            txt = data.decode("utf-8", "replace")
            return [{"t": "p", "text": line} for line in txt.splitlines()]
        if "message/rfc822" in ct or ext in ("mht", "mhtml"):
            self.stats.altchunks["mht"] += 1
            return mht_blocks(data)
        self.stats.altchunks["other"] += 1
        return []

    def story_part(self, target, name):
        try:
            root = self.pkg.xml(target)
        except (PackageError, KeyError):
            return []
        return self.blocks(root, Story(name))

    def notes(self, kind):
        target = next(
            (t for k, t, ext in self.main_rels.values() if k == kind + "s" and not ext), None
        )
        if not target or not self.pkg.exists(target):
            return []
        try:
            root = self.pkg.xml(target)
        except PackageError:
            return []
        out = []
        for n in root.findall(f"{WN}{kind}"):
            if n.get(f"{WN}type") in ("separator", "continuationSeparator", "continuationNotice"):
                continue
            nid = n.get(f"{WN}id")
            num = self.note_numbers[kind].get(nid)
            if num is None:
                continue
            blocks = self.blocks(n, Story(kind))
            out.append({"id": nid, "n": num, "blocks": blocks})
            self.stats.c[kind + "s"] += 1
        out.sort(key=lambda x: (x["n"] == "*", x["n"] if isinstance(x["n"], int) else 0))
        return out

    def comments(self):
        target = next(
            (t for k, t, ext in self.main_rels.values() if k == "comments" and not ext), None
        )
        if not target or not self.pkg.exists(target):
            return []
        try:
            root = self.pkg.xml(target)
        except PackageError:
            return []
        out = []
        for c in root.findall(f"{WN}comment"):
            out.append({"id": c.get(f"{WN}id"), "blocks": self.blocks(c, Story("comment"))})
            self.stats.c["comments"] += 1
        return out

    def sections(self, body):
        sects = [p.find(f"{WN}pPr/{WN}sectPr") for p in body.iter(T_P)]
        sects = [s for s in sects if s is not None]
        final = body.find(f"{WN}sectPr")
        if final is not None:
            sects.append(final)
        out = []
        prev_h = {}
        prev_f = {}
        for s in sects:
            hs = dict(prev_h)
            fs = dict(prev_f)
            for ref in s.findall(f"{WN}headerReference"):
                rel = self.main_rels.get(ref.get(f"{RN}id"))
                if rel and not rel[2]:
                    hs[ref.get(f"{WN}type", "default")] = rel[1]
            for ref in s.findall(f"{WN}footerReference"):
                rel = self.main_rels.get(ref.get(f"{RN}id"))
                if rel and not rel[2]:
                    fs[ref.get(f"{WN}type", "default")] = rel[1]
            prev_h, prev_f = hs, fs
            typ = s.find(f"{WN}type")
            pg = s.find(f"{WN}pgSz")
            cols = s.find(f"{WN}cols")
            out.append(
                {
                    "headers": hs,
                    "footers": fs,
                    "title_pg": bool(on(s.find(f"{WN}titlePg"))),
                    "type": typ.get(VAL) if typ is not None else "nextPage",
                    "orient": (pg.get(f"{WN}orient") if pg is not None else None) or "portrait",
                    "cols": num(cols.get(f"{WN}num", "1") or 1, 1)
                    if cols is not None and (cols.get(f"{WN}num", "1") or "1").isdigit()
                    else 1,
                }
            )
        if not out:
            out.append(
                {
                    "headers": {},
                    "footers": {},
                    "title_pg": False,
                    "type": "nextPage",
                    "orient": "portrait",
                    "cols": 1,
                }
            )
        return out


HTML_HEADINGS = {"h1", "h2", "h3", "h4", "h5", "h6"}
HTML_BLOCKS = HTML_HEADINGS | {
    "address",
    "article",
    "aside",
    "blockquote",
    "body",
    "caption",
    "center",
    "dd",
    "div",
    "dl",
    "dt",
    "figcaption",
    "figure",
    "footer",
    "form",
    "header",
    "hr",
    "li",
    "main",
    "nav",
    "ol",
    "p",
    "pre",
    "section",
    "table",
    "td",
    "th",
    "tr",
    "ul",
}
HTML_SKIP = {"head", "script", "style"}


def mark_spans(pieces, indices):
    spans = []
    at = set(indices)
    pos = 0
    for i, piece in enumerate(pieces):
        if i in at:
            spans.append([pos, pos + len(piece)])
        pos += len(piece)
    return spans


def html_blocks(data):
    from lxml import html as lhtml

    try:
        doc = lhtml.document_fromstring(
            data, parser=lhtml.HTMLParser(no_network=True, recover=True)
        )
    except Exception:
        return []
    out = []
    buf = []
    blocks = []
    skipping = 0

    def flush():
        txt = " ".join("".join(buf).split())
        buf.clear()
        if not txt:
            return
        b: dict[str, Any] = {"t": "p", "text": txt}
        tag = blocks[-1] if blocks else ""
        if tag in HTML_HEADINGS:
            b["h"] = int(tag[1])
            b["hsrc"] = "html"
        out.append(b)

    for event, el in etree.iterwalk(doc, events=("start", "end", "comment", "pi")):
        tag = el.tag if isinstance(el.tag, str) else None
        if event in ("comment", "pi"):
            if el.tail and not skipping:
                buf.append(el.tail)
            continue
        if event == "start":
            if tag in HTML_SKIP:
                skipping += 1
            if skipping:
                continue
            if tag in HTML_BLOCKS:
                flush()
                blocks.append(tag)
            if tag and el.text:
                buf.append(el.text)
            elif tag == "br":
                buf.append(" ")
            continue
        if tag in HTML_SKIP:
            skipping -= 1
        elif skipping:
            continue
        elif tag in HTML_BLOCKS:
            flush()
            blocks.pop()
        if el.tail and not skipping:
            buf.append(el.tail)
    flush()
    return out


def rtf_text(data):
    s = data.decode("latin-1", "replace")
    s = re.sub(
        r"\\'([0-9a-fA-F]{2})",
        lambda m: bytes([int(m.group(1), 16)]).decode("cp1252", "replace"),
        s,
    )
    s = re.sub(r"\\u(-?\d+)\??", lambda m: chr(int(m.group(1)) % 65536), s)
    s = re.sub(r"\\par[d]?\b", "\n", s)
    s = re.sub(r"\{\\\*[^{}]*\}", "", s)
    s = re.sub(r"\\[a-zA-Z]+-?\d* ?", "", s)
    s = s.replace("{", "").replace("}", "")
    return s.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")


def mht_blocks(data):
    import email
    from email import policy

    try:
        msg = email.message_from_bytes(data, policy=policy.default)
        for part in msg.walk():
            if part.get_content_type() == "text/html":
                return html_blocks(part.get_payload(decode=True) or b"")
    except Exception:
        return []
    return []


def doc_props(pkg):
    meta = {}

    def grab(part, fields):
        if not pkg.exists(part):
            return
        try:
            root = pkg.xml(part)
        except PackageError:
            return
        for el in root.iter():
            if not isinstance(el.tag, str):
                continue
            ln = etree.QName(el).localname
            if ln in fields and el.text and el.text.strip():
                meta[fields[ln]] = el.text.strip()[:500]

    rels = {k: t for k, t, ext, _ in pkg.rels("") if not ext}
    grab(
        rels.get("core-properties", "docProps/core.xml"),
        {
            "title": "title",
            "subject": "subject",
            "keywords": "keywords",
            "description": "description",
            "category": "category",
            "language": "language",
            "created": "created",
            "modified": "modified",
            "contentStatus": "status",
        },
    )
    grab(
        rels.get("extended-properties", "docProps/app.xml"),
        {
            "Template": "template",
            "Application": "application",
            "AppVersion": "app_version",
            "Company": "company",
            "Pages": "pages",
            "Words": "words",
            "Characters": "characters",
            "Paragraphs": "paragraphs",
            "Manager": "manager",
            "DocSecurity": "doc_security",
            "TotalTime": "total_time",
        },
    )
    custom = rels.get("custom-properties")
    if custom and pkg.exists(custom):
        try:
            root = pkg.xml(custom)
            names = [p.get("name") for p in root if isinstance(p.tag, str) and p.get("name")]
            if names:
                meta["custom_props"] = names[:30]
        except PackageError:
            pass
    return meta


END_PUNCT = re.compile(r"[.,;!?。，；]$")


def infer_headings(blocks, base_sz):
    """Mark short, bold or enlarged standalone body paragraphs as inferred headings ("ih")."""
    n = 0
    for b in blocks:
        if (
            b.get("t") != "p"
            or b.get("h")
            or b.get("toc")
            or (b.get("list") or {}).get("fmt") == "bullet"
        ):
            continue
        txt = b["text"].strip()
        if not (2 <= len(txt) <= 100) or "\n" in txt or END_PUNCT.search(txt):
            continue
        if not (b.get("bold") or b.get("sz", 0) >= base_sz + 4):
            continue
        if not any(c.isalpha() for c in txt):
            continue
        b["ih"] = True
        n += 1
    return n


def compile_package(pkg, depth=0, deadline=None):
    c = Compiler(pkg, depth, deadline)
    root = pkg.xml(c.main)
    body = root.find(f"{WN}body")
    if body is None:
        body = root
    story = Story("body")
    blocks = c.blocks(body, story)
    sections = c.sections(body)
    if depth:
        return {"body": blocks}
    parts = {}
    for sec in sections:
        for _typ, target in list(sec["headers"].items()) + list(sec["footers"].items()):
            if target not in parts:
                parts[target] = c.story_part(target, "hdr" if "header" in target.lower() else "ftr")
    settings = c.settings
    even_odd = False
    attached_template = None
    protection = None
    if settings is not None:
        even_odd = bool(on(settings.find(f"{WN}evenAndOddHeaders")))
        at = settings.find(f"{WN}attachedTemplate")
        if at is not None:
            rel = c.main_rels.get(at.get(f"{RN}id"))
            if rel:
                attached_template = re.split(r"[\\/]", rel[1])[-1][:120]
        dp = settings.find(f"{WN}documentProtection")
        if (
            dp is not None
            and on(dp.find(f"{WN}enforcement")) is not False
            and dp.get(f"{WN}enforcement") in ("1", "true", "on")
        ):
            protection = dp.get(f"{WN}edit")
        if settings.find(f"{WN}trackRevisions") is not None:
            c.stats.c["track_revisions_on"] = 1
    footnotes = c.notes("footnote")
    endnotes = c.notes("endnote")
    comments = c.comments()
    glossary = any(k == "glossaryDocument" for k, _, ext, _ in pkg.rels(c.main))
    meta = doc_props(pkg)
    if attached_template:
        meta["attached_template"] = attached_template
    if protection:
        meta["protection"] = protection
    dl = c.styles.default_lang
    if dl:
        meta["default_lang"] = {k: v for k, v in dl.items() if v}
    c.stats.c["sections"] = len(sections)
    base = c.styles.prop(c.styles.default_para, "sz") or c.styles.default_size or 20
    c.stats.c["inferred_headings"] = infer_headings(blocks, base)
    stats = c.stats.to_dict()
    if c.image_alts:
        meta["image_alts"] = c.image_alts[:10]
    ir = {
        "version": 1,
        "package": {
            "main": c.main,
            "strict": pkg.strict,
            "glossary": glossary,
            "parts": len(pkg.names),
            "even_odd_headers": even_odd,
        },
        "meta": meta,
        "sections": sections,
        "parts": parts,
        "body": blocks,
        "footnotes": footnotes,
        "endnotes": endnotes,
        "comments": comments,
        "stats": stats,
    }
    return ir


def compile_docx(source, time_limit=None):
    """Compile a .docx path or binary stream to the IR. Raises PackageError when the file is not
    a readable package, its main part or the whole package breaks a safety limit, its markup is
    nested too deeply or it takes longer than time_limit seconds. An optional part that breaks a
    per-part limit or does not parse is left out."""
    pkg = Package(source)
    try:
        ir = compile_package(pkg, deadline=Deadline(time_limit))
        pkg.check_budget()
        return ir
    except RecursionError as e:
        raise PackageError("markup nested too deeply") from e
    finally:
        pkg.close()
