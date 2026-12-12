"""Writes a docxir IR as a DoclingDocument, the shape extracted/{id}.json has always had.

Body paragraphs become text, title, section_header, list_item and formula items, in document
order, with text boxes after the paragraph that anchors them. Tables keep merged cells once,
with their spans. Headers and footers go in the furniture layer as page_header and page_footer
items, and footnotes and endnotes follow the body as footnote items. Images become pictures
without image data; those inside a table, nested tables included, follow the table, and those
inside a text box go with the paragraph that anchors it, which docxir already counts them in.
Nested tables appear as bracketed text in their cell.
"""

from typing import Any

from docling_core.types.doc import (
    ContentLayer,
    DocItemLabel,
    DoclingDocument,
    GroupLabel,
    NodeItem,
    TableCell,
    TableData,
)
from docling_core.types.doc.document import DocumentOrigin
from docxir.backends import by_section, cell_text, para_text, section_stories

DOCX_MIMETYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"


def table_data(table: dict[str, Any]) -> TableData:
    num_rows = len(table["rows"])
    num_cols = max(1, table.get("cols") or 1)
    cells: list[TableCell] = []
    open_vertical: dict[int, TableCell] = {}
    for row_idx, row in enumerate(table["rows"]):
        col = row.get("before", 0)
        still_open: dict[int, TableCell] = {}
        left: TableCell | None = None
        for cell in row["cells"]:
            span = cell.get("span", 1)
            merge = cell.get("vm")
            above = open_vertical.get(col)
            if merge == "continue" and above is not None:
                above.row_span += 1
                above.end_row_offset_idx = row_idx + 1
                still_open[col] = above
                left = None
            elif merge == "hcontinue" and left is not None:
                left.col_span += span
                left.end_col_offset_idx = col + span
            else:
                item = TableCell(
                    text=cell_text(cell),
                    row_span=1,
                    col_span=span,
                    start_row_offset_idx=row_idx,
                    end_row_offset_idx=row_idx + 1,
                    start_col_offset_idx=col,
                    end_col_offset_idx=col + span,
                    column_header=bool(row.get("hdr")),
                )
                cells.append(item)
                if merge == "restart":
                    still_open[col] = item
                left = item
            col += span
        open_vertical = still_open
        num_cols = max(num_cols, col + row.get("after", 0))
    return TableData(num_rows=num_rows, num_cols=num_cols, table_cells=cells)


def cell_images(blocks: list[dict[str, Any]]) -> int:
    total = 0
    for b in blocks:
        if b["t"] == "p":
            total += b.get("img", 0)
        elif b["t"] == "table":
            total += sum(cell_images(c["blocks"]) for row in b["rows"] for c in row["cells"])
    return total


class Builder:
    def __init__(self, doc: DoclingDocument):
        self.doc = doc

    def blocks(
        self,
        blocks: list[dict[str, Any]],
        parent: NodeItem | None,
        layer: ContentLayer,
        label: DocItemLabel = DocItemLabel.TEXT,
        pictures: bool = True,
    ) -> None:
        current_list: NodeItem | None = None
        current_num = None
        for b in blocks:
            kind = b["t"]
            is_list_item = kind == "p" and b.get("list") and not b.get("h")
            num = b["list"].get("num") if is_list_item else None
            if not is_list_item or num != current_num:
                current_list = None
            current_num = num
            if kind == "table":
                self.doc.add_table(data=table_data(b), parent=parent, content_layer=layer)
                for _ in range(cell_images([b]) if pictures else 0):
                    self.doc.add_picture(parent=parent, content_layer=layer)
            elif kind == "textbox":
                self.blocks(b["blocks"], parent, layer, label, pictures=False)
            elif kind == "p":
                current_list = self.paragraph(b, parent, layer, label, current_list, pictures)

    def paragraph(
        self,
        b: dict[str, Any],
        parent: NodeItem | None,
        layer: ContentLayer,
        label: DocItemLabel,
        current_list: NodeItem | None,
        pictures: bool,
    ) -> NodeItem | None:
        for _ in range(b.get("img", 0) if pictures else 0):
            self.doc.add_picture(parent=parent, content_layer=layer)
        text = b["text"].strip()
        if not text:
            return current_list
        if layer != ContentLayer.BODY or label != DocItemLabel.TEXT:
            self.doc.add_text(
                label=label, text=para_text(b).strip(), parent=parent, content_layer=layer
            )
        elif b.get("h") and b.get("hsrc") == "title":
            self.doc.add_title(text=text, parent=parent, content_layer=layer)
        elif b.get("h"):
            level = max(1, min(100, b["h"]))
            self.doc.add_heading(text=text, level=level, parent=parent, content_layer=layer)
        elif b.get("list"):
            if current_list is None:
                current_list = self.doc.add_group(
                    label=GroupLabel.LIST, name="list", parent=parent, content_layer=layer
                )
            lst = b["list"]
            self.doc.add_list_item(
                text=text,
                enumerated=lst.get("fmt") != "bullet",
                marker=lst.get("label") or "",
                parent=current_list,
                content_layer=layer,
            )
        elif b.get("math"):
            self.doc.add_text(
                label=DocItemLabel.FORMULA, text=text, parent=parent, content_layer=layer
            )
        else:
            self.doc.add_text(
                label=DocItemLabel.TEXT, text=text, parent=parent, content_layer=layer
            )
        return current_list


def docling_document(ir: dict[str, Any], name: str, binary_hash: str) -> DoclingDocument:
    doc = DoclingDocument(
        name=name,
        origin=DocumentOrigin(
            mimetype=DOCX_MIMETYPE, binary_hash=binary_hash, filename=f"{name}.docx"
        ),
    )
    build = Builder(doc)
    furniture = ContentLayer.FURNITURE
    shown: set[str] = set()
    for idx, blocks in by_section(ir["body"]) or [(0, [])]:
        for which, label in (
            ("header", DocItemLabel.PAGE_HEADER),
            ("footer", DocItemLabel.PAGE_FOOTER),
        ):
            for part in section_stories(ir, idx, which):
                if part not in shown:
                    shown.add(part)
                    build.blocks(ir["parts"].get(part, []), None, furniture, label)
        build.blocks(blocks, None, ContentLayer.BODY)
    for kind in ("footnotes", "endnotes"):
        for note in ir[kind]:
            build.blocks(note["blocks"], None, ContentLayer.BODY, DocItemLabel.FOOTNOTE)
    return doc
