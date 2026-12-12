"""The catalog-record view of a document, the classifier input that scored best in the view
benchmark. DIGEST_VERSION names its output: change it whenever the output changes."""

import re

from .backends import cell_text, md_blocks, para_text, squash, story_lines, words

DIGEST_VERSION = "b_digest/1"
VIEW_CHARS = 2000


def first_page_header(ir):
    """First-page header and footer text, or empty when it is only a page number."""
    sec = ir["sections"][0] if ir["sections"] else None
    if not sec:
        return "", ""
    out = []
    for which in ("headers", "footers"):
        refs = sec[which]
        part = refs.get("first") if sec.get("title_pg") else refs.get("default")
        lines = story_lines(ir["parts"].get(part, [])) if part else []
        txt = squash(" / ".join(line for line in lines if line.strip()))
        if re.fullmatch(r"[\d\s/|.\-–]*", txt):
            txt = ""
        out.append(txt)
    return out[0], out[1]


def cut(s, n):
    if len(s) <= n:
        return s
    if n <= 1:
        return ""
    s = s[: n - 1]
    sp = s.rfind(" ")
    if sp > n * 0.7:
        s = s[:sp]
    return s.rstrip() + "…"


def meta_line(ir, keys):
    m = ir["meta"]
    parts = []
    for k in keys:
        v = m.get(k)
        if not v:
            continue
        v = squash(v)
        if k == "template":
            base = re.split(r"[\\/]", v)[-1]
            if re.match(r"(?i)^normal(\.dot[mx]?)?$", base) or not base:
                continue
            v = base
        parts.append(f"{k.capitalize()}: {cut(v, 120)}")
    tpl = m.get("attached_template")
    if (
        "template" in keys
        and tpl
        and not re.match(r"(?i)^normal", tpl)
        and not any(p.startswith("Template:") for p in parts)
    ):
        parts.append(f"Template: {cut(tpl, 80)}")
    return " | ".join(parts)


def _outline(ir):
    body = ir["body"]
    heads = [(b["h"], squash(b["text"])) for b in body if b.get("t") == "p" and b.get("h")]
    if len(heads) >= 2:
        return heads, "h"
    inferred = [
        (1, squash(para_text(b))) for b in body if b.get("t") == "p" and (b.get("ih") or b.get("h"))
    ]
    if len(inferred) >= 2:
        return inferred, "ih"
    top = [
        (1, squash(para_text(b)))
        for b in body
        if b.get("t") == "p"
        and b.get("list")
        and b["list"].get("fmt") != "bullet"
        and (b["list"].get("lvl") or 0) == 0
        and len(b["text"]) <= 90
    ]
    if len(top) >= 3:
        return top, "list"
    return [], "h"


def _profile(ir):
    m, s = ir["meta"], ir["stats"]
    items = []
    pages = m.get("pages")
    if pages and pages.isdecimal() and int(pages) > 0:
        items.append(f"{pages} page" + ("s" if pages != "1" else ""))
    items.append(f"{words(ir)} words")
    for key, label in (
        ("tables", "tables"),
        ("images", "images"),
        ("charts", "charts"),
        ("list_items", "list items"),
        ("headings", "headings"),
        ("form_fields", "form fields"),
        ("sdt", "content controls"),
        ("footnotes", "footnotes"),
        ("endnotes", "endnotes"),
        ("comments", "comments"),
        ("textboxes", "text boxes"),
        ("equations", "equations"),
    ):
        v = s.get(key, 0)
        if v:
            items.append(f"{v} {label}")
    if any(s.get(k, 0) for k in ("ins", "del", "move_to", "move_from")):
        items.append("tracked changes")
    if s.get("sections", 1) > 1:
        items.append(f"{s['sections']} sections")
    fields = s.get("fields", {})
    notable = [
        k
        for k in (
            "MERGEFIELD",
            "TOC",
            "FORMTEXT",
            "FORMCHECKBOX",
            "REF",
            "SEQ",
            "DATE",
            "MACROBUTTON",
            "FILLIN",
            "DOCPROPERTY",
        )
        if fields.get(k)
    ]
    if notable:
        items.append("fields " + "/".join(notable))
    if any(sec.get("orient") == "landscape" for sec in ir["sections"]):
        items.append("landscape")
    if any(sec.get("cols", 1) > 1 for sec in ir["sections"]):
        items.append("multi-column")
    if m.get("protection"):
        items.append(f"protected:{m['protection']}")
    return "Profile: " + ", ".join(items)


def _body_paras(ir):
    return [b for b in ir["body"] if b.get("t") == "p" and not b.get("toc") and b["text"].strip()]


def view_digest(ir, limit=VIEW_CHARS):
    """The catalog record: metadata, a profile of the document's structure, the first-page
    header and footer, then the whole text when it fits. Otherwise the opening, the heading
    outline, the first paragraph under the first headings, table header rows and the closing,
    each capped, with the budget the others leave going to the opening. Never longer than
    limit characters."""
    secs = {}
    ml = meta_line(ir, keys=("title", "subject", "keywords", "category", "company", "template"))
    if ml:
        secs["meta"] = ml
    secs["profile"] = _profile(ir)
    hdr, ftr = first_page_header(ir)
    hf = []
    if hdr:
        hf.append("Header: " + cut(hdr, 160))
    if ftr:
        hf.append("Footer: " + cut(ftr, 100))
    if hf:
        secs["hf"] = "\n".join(hf)
    opening_lines = md_blocks(ir["body"], compact=True, skip_toc=True)
    opening_full = "\n".join(opening_lines)
    head = "\n".join(secs[k] for k in ("meta", "profile", "hf") if k in secs)
    if len(head) + len("\nText:\n") + len(opening_full) <= limit:
        return (head + "\nText:\n" + opening_full).strip()
    heads, src = _outline(ir)
    seen_open = opening_full[:700]
    if heads:
        lines = []
        counts = {}
        for _, txt in heads:
            counts[txt.lower()] = counts.get(txt.lower(), 0) + 1
        shown = set()
        skipped = 0
        for lvl, txt in heads:
            key = txt.lower()
            if key in shown:
                continue
            shown.add(key)
            if txt[:50] in seen_open:
                skipped += 1
                continue
            rep = f" (x{counts[key]})" if counts[key] > 1 else ""
            lines.append("  " * (max(1, min(lvl, 4)) - 1) + cut(txt, 70) + rep)
        if lines:
            label = "Outline" + (f" (after {skipped} shown above)" if skipped else "") + ":"
            secs["outline"] = (
                label
                + "\n"
                + "\n".join(lines[:60])
                + (f"\n(+{len(lines) - 60} more)" if len(lines) > 60 else "")
            )
    leads = []
    body = ir["body"]
    if src in ("h", "ih"):
        styled_only = src == "h"
        for i, b in enumerate(body):
            if len(leads) >= 5:
                break
            if b.get("t") != "p" or not (
                b.get("h") if styled_only else (b.get("ih") or b.get("h"))
            ):
                continue
            for nb in body[i + 1 : i + 6]:
                if nb.get("t") == "p" and (nb.get("h") or nb.get("ih")):
                    break
                if nb.get("t") == "p" and len(nb["text"].strip()) >= 20:
                    if squash(nb["text"])[:60] in opening_full[: limit // 2]:
                        break
                    if any(squash(para_text(nb))[:60] in x for x in leads):
                        break
                    leads.append(
                        f"- {cut(squash(b['text']), 40)}: {cut(squash(para_text(nb)), 140)}"
                    )
                    break
    if leads:
        secs["leads"] = "Section leads:\n" + "\n".join(leads)
    tables = [b for b in body if b.get("t") == "table"]
    if tables:
        tl = []
        seen_t = set()
        for tb in tables:
            if len(tl) >= 4:
                break
            rows = tb["rows"]
            hdr_row = next(
                (r for r in rows if sum(1 for c in r["cells"] if cell_text(c).strip()) >= 2), None
            )
            if hdr_row is None and rows:
                hdr_row = rows[0]
            cells = [cut(squash(cell_text(c)), 30) for c in hdr_row["cells"]] if hdr_row else []
            cells = [c for c in cells if c]
            line = cut(" | ".join(cells), 120)
            if line in seen_t:
                continue
            seen_t.add(line)
            tl.append(f"- {len(rows)}x{tb.get('cols', 0)}: " + line)
        secs["tables"] = f"Tables ({len(tables)}):\n" + "\n".join(tl)
    paras = _body_paras(ir)
    tail = squash(" / ".join(para_text(b) for b in paras[-8:]))
    caps = {
        "meta": 220,
        "profile": 200,
        "hf": 270,
        "outline": 520,
        "leads": 330,
        "tables": 240,
        "closing": 210,
    }
    order = ["meta", "profile", "hf", "opening", "outline", "leads", "tables", "closing"]
    fixed = {k: cut(v, caps[k]) for k, v in secs.items()}
    closing_full = "Closing: …" + tail[-190:] if tail else ""
    sep = 2 * 8
    used = sum(len(v) for v in fixed.values()) + sep
    budget_open = max(300, limit - used - min(len(closing_full), caps["closing"]))
    opening = "Opening:\n" + cut(opening_full, budget_open) if opening_full else ""
    if opening_full and len(opening_full) <= budget_open:
        closing_full = ""
    fixed["opening"] = opening
    fixed["closing"] = cut(closing_full, caps["closing"])
    out = "\n".join(fixed[k] for k in order if fixed.get(k))
    if len(out) > limit:
        over = len(out) - limit
        fixed["opening"] = cut(opening, max(0, len(opening) - over - 2))
        out = "\n".join(fixed[k] for k in order if fixed.get(k))
    return out[:limit]
