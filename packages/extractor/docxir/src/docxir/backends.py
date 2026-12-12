"""Back-ends that write text targets from the IR: faithful text and markdown."""

import re

WS = re.compile(r"[ \t\u00a0\u2000-\u200b\u3000]+")
TOC_PAGE = re.compile(r"\t\s*\d+\s*$")
MD_LEAD = re.compile(r"^(\s*)(?:([#>*+\-])|(\d+)([.)]\s))")


def squash(s):
    return WS.sub(" ", s.replace("\n", " ")).strip()


def marked_text(b, markers: bool | str = True):
    """The paragraph text with its generated note markers kept as [1], written as markdown
    footnote references when markers is "md", or removed when markers is False."""
    t = b["text"]
    spans = b.get("marks")
    if not spans or markers is True:
        return t
    out = []
    pos = 0
    for s, e in spans:
        out.append(t[pos:s])
        if markers == "md":
            out.append("[^" + t[s + 1 : e - 1] + "]")
        pos = e
    out.append(t[pos:])
    return "".join(out)


def para_text(b, labels=True, markers: bool | str = True):
    t = marked_text(b, markers)
    if labels and b.get("list") and b["list"].get("label"):
        t = b["list"]["label"] + " " + t
    return t


def cell_text(cell, sep=" ", labels=True, markers: bool | str = True):
    parts = []
    for b in cell["blocks"]:
        if b["t"] == "p":
            s = para_text(b, labels, markers).strip()
            if s:
                parts.append(s)
        elif b["t"] == "table":
            rows = []
            for r in b["rows"]:
                rows.append(" | ".join(cell_text(c, " ", labels, markers) for c in r["cells"]))
            parts.append("[" + "; ".join(rows) + "]")
        elif b["t"] == "textbox":
            parts.append(cell_text({"blocks": b["blocks"]}, sep, labels, markers))
    return sep.join(parts)


def row_cells(row, ncols, render):
    out = [""] * row.get("before", 0)
    for c in row["cells"]:
        out.append(render(c))
        out.extend([""] * (c.get("span", 1) - 1))
    out.extend([""] * row.get("after", 0))
    if len(out) < ncols:
        out.extend([""] * (ncols - len(out)))
    return out


def story_lines(blocks, labels=True, markers=True):
    out = []
    for b in blocks:
        t = b["t"]
        if t == "p":
            out.append(para_text(b, labels, markers))
        elif t == "table":
            for r in b["rows"]:
                out.append("\t".join(row_cells(r, 0, lambda c: cell_text(c, " ", labels, markers))))
        elif t == "textbox":
            out.extend(story_lines(b["blocks"], labels, markers))
    return out


def section_stories(ir, idx, which):
    """Distinct header or footer parts used by section idx, in display order: first, default,
    even."""
    sec = ir["sections"][min(idx, len(ir["sections"]) - 1)] if ir["sections"] else None
    if not sec:
        return []
    refs = sec["headers" if which == "header" else "footers"]
    order = []
    if sec.get("title_pg") and refs.get("first"):
        order.append(refs["first"])
    if refs.get("default"):
        order.append(refs["default"])
    if ir["package"].get("even_odd_headers") and refs.get("even"):
        order.append(refs["even"])
    seen = []
    for p in order:
        if p not in seen:
            seen.append(p)
    return seen


def by_section(blocks):
    groups = []
    for b in blocks:
        s = b.get("sect", 0)
        if not groups or groups[-1][0] != s:
            groups.append((s, []))
        groups[-1][1].append(b)
    return groups


def faithful(ir, labels=True, markers=True, include_hf=True, include_notes=True):
    """Every visible story as plain lines. Each header and footer part appears once, at the
    start or end of the first section that uses it; footnotes and endnotes follow the body."""
    lines = []
    shown = set()
    groups = by_section(ir["body"]) or [(0, [])]
    for s, blocks in groups:
        if include_hf:
            for p in section_stories(ir, s, "header"):
                if p not in shown:
                    shown.add(p)
                    lines.extend(story_lines(ir["parts"].get(p, []), labels, markers))
        lines.extend(story_lines(blocks, labels, markers))
        if include_hf:
            for p in section_stories(ir, s, "footer"):
                if p not in shown:
                    shown.add(p)
                    lines.extend(story_lines(ir["parts"].get(p, []), labels, markers))
    if include_notes:
        for kind, prefix in (("footnotes", ""), ("endnotes", "e")):
            for n in ir[kind]:
                body = story_lines(n["blocks"], labels, markers)
                if not any(x.strip() for x in body):
                    continue
                numbered = markers and n.get("n") not in (None, "*")
                mark = f"[{prefix}{n['n']}] " if numbered else ""
                lines.append(mark + "\n".join(body).strip())
    text = "\n".join(lines)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip() + "\n"


def words(ir):
    """Words in the body and notes, without headers, footers, list labels or note markers."""
    body = faithful(ir, labels=False, markers=False, include_hf=False, include_notes=True)
    return len(body.split())


def md_escape_lead(s):
    """Escape a leading character that would start a heading, quote or list. An ordered-list
    number is escaped at its delimiter, since a backslash before a digit stays visible."""

    def escape(m):
        indent, mark, number, delimiter = m.groups()
        if mark:
            return f"{indent}\\{mark}"
        return f"{indent}{number}\\{delimiter}"

    return MD_LEAD.sub(escape, s, count=1)


def md_cell(c):
    s = cell_text(c, "<br>", markers="md")
    return s.replace("\n", "<br>").replace("|", "\\|").strip()


def md_para(b, compact=False):
    text = marked_text(b, "md")
    if b.get("toc") and compact:
        text = TOC_PAGE.sub("", text)
    text = text.replace("\t", " ").strip() if compact else text.replace("\t", "    ").rstrip()
    if not text.strip():
        return None
    if b.get("h"):
        label = (b.get("list") or {}).get("label")
        if label and (b["list"].get("fmt") != "bullet"):
            text = label + " " + text
        return "#" * max(1, min(6, b["h"])) + " " + squash(text)
    lst = b.get("list")
    if lst:
        ind = "  " * min(lst.get("lvl", 0) or 0, 8)
        label = lst.get("label") or ""
        if lst.get("fmt") == "bullet":
            return f"{ind}- {squash(text)}"
        if re.fullmatch(r"[0-9]+[.)]", label):
            return f"{ind}{label} {squash(text)}"
        return f"{ind}- {label} {squash(text)}".replace("-  ", "- ")
    if b.get("ih"):
        return f"**{squash(text)}**"
    if compact:
        return squash(text)
    return "  \n".join(md_escape_lead(line) for line in text.split("\n"))


def md_table(b, compact=False):
    """A pipe table; in compact form a single-column layout table is unwrapped into its blocks
    and empty rows and trailing empty cells are dropped."""
    ncols = max(1, b.get("cols") or 1)
    rows = []
    if compact and all(len(r["cells"]) <= 1 for r in b["rows"]):
        for r in b["rows"]:
            for c in r["cells"]:
                rows.extend(md_blocks(c["blocks"], compact=True))
        return rows
    if compact:
        for r in b["rows"]:
            cells = row_cells(r, ncols, lambda c: squash(cell_text(c, " / ")))
            if not any(c.strip() for c in cells):
                continue
            while cells and not cells[-1].strip():
                cells.pop()
            rows.append("| " + " | ".join(cells) + " |")
        return rows
    for r in b["rows"]:
        cells = row_cells(r, ncols, md_cell)
        rows.append("| " + " | ".join(cells) + " |")
    if not rows:
        return []
    return [rows[0], "|" + "---|" * ncols] + rows[1:]


def md_blocks(blocks, compact=False, skip_toc=False):
    out = []
    prev_list = False
    for b in blocks:
        t = b["t"]
        if t == "p":
            if skip_toc and b.get("toc"):
                continue
            s = md_para(b, compact)
            if s is not None:
                is_list = bool(b.get("list")) and not b.get("h")
                if is_list and prev_list and not compact:
                    out[-1] += "\n" + s
                else:
                    out.append(s)
                prev_list = is_list
            continue
        prev_list = False
        if t == "table":
            rows = md_table(b, compact)
            if rows:
                out.append("\n".join(rows))
        elif t == "textbox":
            out.extend(md_blocks(b["blocks"], compact, skip_toc))
    return out


def markdown(ir):
    out = []
    shown = set()
    for s, blocks in by_section(ir["body"]) or [(0, [])]:
        hs = [p for p in section_stories(ir, s, "header") if p not in shown]
        shown.update(hs)
        txt = [x for p in hs for x in md_blocks(ir["parts"].get(p, []))]
        if txt:
            out.append("<!-- header -->\n" + "\n\n".join(txt) + "\n<!-- /header -->")
        out.extend(md_blocks(blocks))
        fs = [p for p in section_stories(ir, s, "footer") if p not in shown]
        shown.update(fs)
        txt = [x for p in fs for x in md_blocks(ir["parts"].get(p, []))]
        if txt:
            out.append("<!-- footer -->\n" + "\n\n".join(txt) + "\n<!-- /footer -->")
    for kind, prefix in (("footnotes", ""), ("endnotes", "e")):
        for n in ir[kind]:
            body = " ".join(squash(x) for x in md_blocks(n["blocks"], compact=True))
            if body:
                mark = f"[^{prefix}{n['n']}]: " if n.get("n") not in (None, "*") else "[^*]: "
                out.append(mark + body)
    return "\n\n".join(out).strip() + "\n"
