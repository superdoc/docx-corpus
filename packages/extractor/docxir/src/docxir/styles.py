"""Style and numbering resolution (basedOn chains, outline levels, abstractNum/num, list labels)."""

import re

from .package import W

WN = f"{{{W}}}"
VAL = f"{WN}val"

HEADING_NAME = re.compile(
    r"^(heading|überschrift|uberschrift|titre|título|titulo|titolo|kop|nagłówek|naglowek|"
    r"заголовок|nadpis|rubrik|otsikko|overskrift|başlık|baslik|标题|標題|見出し|제목|antraštė|"
    r"naslov|címsor|virsraksts|pealkiri|επικεφαλίδα|כותרת|عنوان|tiêu đề|judul|encabezado|"
    r"cabeçalho|intestazione|rubrica|titlu|заглавие|заголовак|наслов|heading )\s*(\d)$",
    re.I,
)
TITLE_NAMES = {
    "title",
    "titel",
    "titre",
    "título",
    "titulo",
    "titolo",
    "tytuł",
    "název",
    "nazev",
    "название",
    "заголовок",
    "rubrik",
    "otsikko",
    "titlu",
    "cím",
    "naslov",
    "pavadinimas",
    "表題",
    "表题",
}
SUBTITLE_NAMES = {
    "subtitle",
    "untertitel",
    "sous-titre",
    "subtítulo",
    "sottotitolo",
    "podtytuł",
    "podtitul",
    "подзаголовок",
    "undertitel",
    "alaotsikko",
    "副标题",
    "副題",
}
TOC_NAME = re.compile(
    r"^(toc|inhaltsverzeichnis|table des matières|оглавление|obsah|spis treści|目录|目次)\s*\d",
    re.I,
)


def on(el, default=True):
    """OOXML on/off property: present without val means true."""
    if el is None:
        return None
    v = el.get(VAL)
    if v is None:
        return default
    return v.lower() not in ("0", "false", "off", "none")


def num(s, default=None):
    try:
        return int(s)
    except (TypeError, ValueError):
        return default


def ival(el, default=None):
    if el is None:
        return default
    return num(el.get(VAL), default)


class Styles:
    def __init__(self, root):
        self.by_id = {}
        self.default_para = None
        self.default_size = 20
        self.default_lang = None
        self._cache = {}
        if root is None:
            return
        dd = root.find(f"{WN}docDefaults")
        if dd is not None:
            rpr = dd.find(f"{WN}rPrDefault/{WN}rPr")
            if rpr is not None:
                self.default_size = ival(rpr.find(f"{WN}sz"), 20)
            lang = dd.find(f"{WN}rPrDefault/{WN}rPr/{WN}lang")
            self.default_lang = (
                None
                if lang is None
                else {
                    "latin": lang.get(VAL),
                    "eastAsia": lang.get(f"{WN}eastAsia"),
                    "bidi": lang.get(f"{WN}bidi"),
                }
            )
        for s in root.iter(f"{WN}style"):
            sid = s.get(f"{WN}styleId")
            if sid is None:
                continue
            name_el = s.find(f"{WN}name")
            based = s.find(f"{WN}basedOn")
            ppr = s.find(f"{WN}pPr")
            rpr = s.find(f"{WN}rPr")
            d = {
                "type": s.get(f"{WN}type", "paragraph"),
                "name": (name_el.get(VAL) if name_el is not None else sid) or sid,
                "based_on": based.get(VAL) if based is not None else None,
                "outline": None,
                "num": None,
                "ilvl": None,
                "b": None,
                "sz": None,
                "vanish": None,
            }
            if ppr is not None:
                d["outline"] = ival(ppr.find(f"{WN}outlineLvl"))
                numpr = ppr.find(f"{WN}numPr")
                if numpr is not None:
                    d["num"] = (
                        numpr.find(f"{WN}numId").get(VAL)
                        if numpr.find(f"{WN}numId") is not None
                        else None
                    )
                    d["ilvl"] = ival(numpr.find(f"{WN}ilvl"))
            if rpr is not None:
                d["b"] = on(rpr.find(f"{WN}b"))
                d["sz"] = ival(rpr.find(f"{WN}sz"))
                d["vanish"] = on(rpr.find(f"{WN}vanish"))
            self.by_id[sid] = d
            if s.get(f"{WN}default") in ("1", "true", "on") and d["type"] == "paragraph":
                self.default_para = sid

    def chain(self, sid):
        seen = []
        while sid is not None and sid in self.by_id and sid not in seen and len(seen) < 30:
            seen.append(sid)
            sid = self.by_id[sid]["based_on"]
        return seen

    def prop(self, sid, key):
        for s in self.chain(sid):
            v = self.by_id[s][key]
            if v is not None:
                return v
        return None

    def name(self, sid):
        if sid in self.by_id:
            return self.by_id[sid]["name"]
        return sid

    def classify(self, sid):
        """(kind, level): kind is heading, title, subtitle, toc or None, from the style names
        along the basedOn chain and the inherited outline level."""
        if sid is None:
            sid = self.default_para
        key = sid
        if key in self._cache:
            return self._cache[key]
        res = (None, 0)
        for s in self.chain(sid) or ([sid] if sid else []):
            name = (self.by_id[s]["name"] if s in self.by_id else s or "").strip()
            low = name.lower()
            m = HEADING_NAME.match(low) or HEADING_NAME.match(s.lower() if s else "")
            if TOC_NAME.match(low):
                res = ("toc", 0)
                break
            if m and m.group(2) != "0":
                res = ("heading", int(m.group(2)))
                break
            if low in TITLE_NAMES or (s or "").lower() == "title":
                res = ("title", 1)
                break
            if low in SUBTITLE_NAMES or (s or "").lower() == "subtitle":
                res = ("subtitle", 2)
                break
        if res[0] is None:
            ol = self.prop(sid, "outline")
            if ol is not None and 0 <= ol <= 8:
                res = ("heading", ol + 1)
        self._cache[key] = res
        return res


ROMAN = [
    (1000, "m"),
    (900, "cm"),
    (500, "d"),
    (400, "cd"),
    (100, "c"),
    (90, "xc"),
    (50, "l"),
    (40, "xl"),
    (10, "x"),
    (9, "ix"),
    (5, "v"),
    (4, "iv"),
    (1, "i"),
]
CN_DIGITS = "零一二三四五六七八九"
RU_LOWER = "абвгдежзиклмнопрстуфхцчшщэюя"
ENCLOSED = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳"
TIANGAN = "甲乙丙丁戊己庚辛壬癸"
FULL_WIDTH_DIGITS = str.maketrans("0123456789", "０１２３４５６７８９")


HEBREW_ALPHA = "אבגדהוזחטיכלמנסעפצקרשת"
ARABIC_ALPHA = "أبتثجحخدذرزسشصضطظعغفقكلمنهوي"
ARABIC_ABJAD = "أبجدهوزحطيكلمنسعفصقرشتثخذضظغ"


def hebrew_gematria(n):
    if n <= 0 or n >= 1000:
        return str(n)
    out = ""
    for v, ch in ((400, "ת"), (300, "ש"), (200, "ר"), (100, "ק")):
        while n >= v:
            out += ch
            n -= v
    if n in (15, 16):
        return out + ("טו" if n == 15 else "טז")
    tens = "יכלמנסעפצ"
    if n >= 10:
        out += tens[n // 10 - 1]
        n %= 10
    if n:
        out += "אבגדהוזחט"[n - 1]
    return out


def roman(n):
    if n <= 0 or n > 4999:
        return str(n)
    out = []
    for v, s in ROMAN:
        while n >= v:
            out.append(s)
            n -= v
    return "".join(out)


def letters(n):
    if n <= 0 or n > 32767:
        return str(n)
    k = (n - 1) // 26 + 1
    return chr(ord("a") + (n - 1) % 26) * k


def chinese(n):
    if n <= 0 or n >= 100000:
        return str(n)
    if n < 10:
        return CN_DIGITS[n]
    if n < 20:
        return "十" + (CN_DIGITS[n % 10] if n % 10 else "")
    if n < 100:
        return CN_DIGITS[n // 10] + "十" + (CN_DIGITS[n % 10] if n % 10 else "")
    return "".join(CN_DIGITS[int(c)] for c in str(n))


def fmt_number(n, fmt):
    f = fmt or "decimal"
    if f in (
        "decimal",
        "ordinal",
        "cardinalText",
        "ordinalText",
        "decimalHalfWidth",
        "decimalFullWidth2",
    ):
        return str(n)
    if f == "decimalFullWidth":
        return str(n).translate(FULL_WIDTH_DIGITS)
    if f == "hebrew1":
        return hebrew_gematria(n)
    if f == "hebrew2":
        return HEBREW_ALPHA[(n - 1) % 22] if n > 0 else str(n)
    if f == "arabicAlpha":
        return ARABIC_ALPHA[(n - 1) % 28] if n > 0 else str(n)
    if f == "arabicAbjad":
        return ARABIC_ABJAD[(n - 1) % 28] if n > 0 else str(n)
    if f == "decimalZero":
        return f"{n:02d}"
    if f == "lowerRoman":
        return roman(n)
    if f == "upperRoman":
        return roman(n).upper()
    if f == "lowerLetter":
        return letters(n)
    if f == "upperLetter":
        return letters(n).upper()
    if f in (
        "chineseCounting",
        "chineseCountingThousand",
        "japaneseCounting",
        "taiwaneseCounting",
        "ideographDigital",
        "chineseLegalSimplified",
        "koreanCounting",
        "taiwaneseCountingThousand",
    ):
        return chinese(n)
    if f in ("ideographTraditional",):
        return TIANGAN[(n - 1) % 10]
    if f in ("decimalEnclosedCircle", "decimalEnclosedCircleChinese"):
        return ENCLOSED[n - 1] if 0 < n <= 20 else str(n)
    if f in ("decimalEnclosedParen",):
        return f"({n})"
    if f == "russianLower":
        return RU_LOWER[(n - 1) % 28] if n > 0 else str(n)
    if f == "russianUpper":
        return RU_LOWER[(n - 1) % 28].upper() if n > 0 else str(n)
    if f == "none":
        return ""
    return str(n)


class Numbering:
    def __init__(self, root, styles):
        self.abstract = {}
        self.nums = {}
        self.styles = styles
        if root is None:
            return
        for a in root.iter(f"{WN}abstractNum"):
            aid = a.get(f"{WN}abstractNumId")
            levels = {}
            for lvl in a.findall(f"{WN}lvl"):
                levels[num(lvl.get(f"{WN}ilvl"), 0)] = self._lvl(lvl)
            nsl = a.find(f"{WN}numStyleLink")
            self.abstract[aid] = {
                "levels": levels,
                "numStyleLink": nsl.get(VAL) if nsl is not None else None,
            }
        for n in root.iter(f"{WN}num"):
            nid = n.get(f"{WN}numId")
            an = n.find(f"{WN}abstractNumId")
            ov = {}
            for o in n.findall(f"{WN}lvlOverride"):
                il = num(o.get(f"{WN}ilvl"), 0)
                so = o.find(f"{WN}startOverride")
                lv = o.find(f"{WN}lvl")
                ov[il] = {"start": ival(so), "lvl": self._lvl(lv) if lv is not None else None}
            self.nums[nid] = {"aid": an.get(VAL) if an is not None else None, "ov": ov}
        self.counters = {}
        self.restarted = set()

    @staticmethod
    def _lvl(lvl):
        def v(tag):
            e = lvl.find(f"{WN}{tag}")
            return e.get(VAL) if e is not None else None

        start = v("start")
        restart = v("lvlRestart")
        return {
            "start": num(start) if start and start.lstrip("-").isdigit() else None,
            "fmt": v("numFmt") or "decimal",
            "text": v("lvlText"),
            "restart": num(restart) if restart and restart.isdigit() else None,
            "isLgl": lvl.find(f"{WN}isLgl") is not None and on(lvl.find(f"{WN}isLgl")),
            "pStyle": v("pStyle"),
        }

    def _abstract_for(self, nid, depth=0):
        n = self.nums.get(nid)
        if n is None or depth > 5:
            return None, None
        aid = n["aid"]
        a = self.abstract.get(aid)
        if a is not None and a["numStyleLink"] and not a["levels"]:
            st = self.styles.by_id.get(a["numStyleLink"])
            if st and st["num"] and st["num"] != nid:
                return self._abstract_for(st["num"], depth + 1)
        return aid, a

    def level_for_style(self, nid, style_chain):
        aid, a = self._abstract_for(nid)
        if a is None:
            return None
        for sid in style_chain:
            for il, lv in a["levels"].items():
                if lv.get("pStyle") == sid:
                    return il
        return None

    def level(self, nid, ilvl):
        n = self.nums.get(nid)
        if n is None:
            return None
        aid, a = self._abstract_for(nid)
        ov = n["ov"].get(ilvl)
        if ov and ov["lvl"]:
            return ov["lvl"]
        if a is None:
            return None
        return a["levels"].get(ilvl)

    def _start(self, nid, ilvl):
        """Where a num starts a level: its replaced level, else its startOverride, else the
        abstractNum's level."""
        lv = self.level(nid, ilvl)
        o = self.nums[nid]["ov"].get(ilvl) or {}
        replaced = (o.get("lvl") or {}).get("start")
        if replaced is None and o.get("start") is not None:
            return o["start"]
        start = lv["start"] if lv else None
        return 1 if start is None else start

    def next_label(self, nid, ilvl, story):
        """Advance the counter for (num, ilvl) and return (label, fmt), counting as Word does.
        Every num of one abstractNum shares its counters. A paragraph sets where the levels below
        it start next, and a level that is skipped over counts as started. A num's startOverride
        restarts its level once, the first time the num uses it."""
        n = self.nums.get(nid)
        if n is None:
            return None, None
        aid, a = self._abstract_for(nid)
        lv = self.level(nid, ilvl)
        if lv is None:
            return None, None
        levels = a["levels"] if a else {}
        c, starts = self.counters.setdefault((story, aid), ({}, {}))

        def start_of(il):
            if il in starts:
                return starts[il]
            start = levels[il]["start"] if il in levels else None
            return 1 if start is None else start

        for parent in {*levels, *n["ov"]}:
            if parent < ilvl and parent not in c and self.level(nid, parent):
                c[parent] = start_of(parent)
        override = (n["ov"].get(ilvl) or {}).get("start")
        if override is not None and (story, nid, ilvl) not in self.restarted:
            self.restarted.update((story, nid, il) for il in n["ov"] if il <= ilvl)
            c[ilvl] = self._start(nid, ilvl)
        elif ilvl in c:
            c[ilvl] += 1
        else:
            c[ilvl] = start_of(ilvl)
        for deeper in {*c, *levels, *n["ov"]}:
            if deeper > ilvl:
                dl = self.level(nid, deeper)
                r = dl["restart"] if dl else None
                if r is None or (r != 0 and ilvl + 1 <= r):
                    c.pop(deeper, None)
                    starts[deeper] = self._start(nid, deeper)
        fmt = lv["fmt"]
        if fmt == "bullet":
            return "•", "bullet"
        text = lv["text"]
        if text is None:
            return fmt_number(c[ilvl], fmt) + ".", fmt
        legal = lv["isLgl"]

        def rep(m):
            k = int(m.group(1)) - 1
            val = c.get(k)
            if val is None:
                val = start_of(k)
            l2 = self.level(nid, k)
            f2 = "decimal" if legal else (l2["fmt"] if l2 else "decimal")
            return fmt_number(val, f2)

        return re.sub(r"%([1-9])", rep, text), fmt
