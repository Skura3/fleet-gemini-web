#!/usr/bin/env python3
"""
Fleet Local Document Engine (zero third-party Python dependencies).
Converts Markdown (with headings, lists, code fences, tables, callouts, and local PNG/JPEG images)
into clean OOXML (.docx) and optionally exports .pdf via LibreOffice soffice.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
WP_NS = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
PIC_NS = "http://schemas.openxmlformats.org/drawingml/2006/picture"


def get_image_dimensions(path: Path) -> tuple[int, int]:
    data = path.read_bytes()
    if len(data) >= 24 and data[:8] == b"\x89PNG\r\n\x1a\n":
        w, h = struct.unpack(">II", data[16:24])
        return max(1, w), max(1, h)
    if len(data) >= 4 and data[:2] == b"\xff\xd8":
        idx = 2
        while idx < len(data) - 9:
            if data[idx] != 0xFF:
                idx += 1
                continue
            marker = data[idx + 1]
            if marker in (0xC0, 0xC1, 0xC2):
                h, w = struct.unpack(">HH", data[idx + 5 : idx + 9])
                return max(1, w), max(1, h)
            if idx + 4 > len(data):
                break
            seg_len = struct.unpack(">H", data[idx + 2 : idx + 4])[0]
            if seg_len < 2:
                break
            idx += 2 + seg_len
    return 800, 450


def parse_markdown_blocks(md_text: str):
    lines = md_text.replace("\r\n", "\n").split("\n")
    blocks = []
    i = 0
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()

        if not stripped:
            i += 1
            continue

        # Code block
        if stripped.startswith("```"):
            lang = stripped[3:].strip()
            code_lines = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith("```"):
                code_lines.append(lines[i])
                i += 1
            i += 1
            blocks.append({"type": "code", "lang": lang, "text": "\n".join(code_lines)})
            continue

        # Headings
        hm = re.match(r"^(#{1,4})\s+(.+)$", stripped)
        if hm:
            blocks.append({"type": "heading", "level": len(hm.group(1)), "text": hm.group(2).strip()})
            i += 1
            continue

        # Image: ![alt](path)
        im = re.match(r"^!\[(.*?)\]\((.+?)\)$", stripped)
        if im:
            blocks.append({"type": "image", "alt": im.group(1).strip(), "path": im.group(2).strip()})
            i += 1
            continue

        # Table
        if "|" in stripped and i + 1 < len(lines) and re.match(r"^\|?[\s:|-]+\|?$", lines[i + 1].strip()):
            rows = []
            while i < len(lines) and "|" in lines[i]:
                row_raw = lines[i].strip().strip("|")
                cells = [c.strip() for c in row_raw.split("|")]
                rows.append(cells)
                i += 1
            if len(rows) >= 2:
                blocks.append({"type": "table", "header": rows[0], "rows": rows[2:]})
            continue

        # Blockquote / Callout
        if stripped.startswith(">"):
            quote_lines = []
            while i < len(lines) and lines[i].strip().startswith(">"):
                quote_lines.append(lines[i].strip().lstrip(">").strip())
                i += 1
            blocks.append({"type": "quote", "text": " ".join(quote_lines)})
            continue

        # Bullet / Numbered list
        lm = re.match(r"^(\s*[-*+]|\s*\d+\.)\s+(.+)$", line)
        if lm:
            items = []
            ordered = lm.group(1).strip().endswith(".")
            while i < len(lines):
                m2 = re.match(r"^(\s*[-*+]|\s*\d+\.)\s+(.+)$", lines[i])
                if not m2:
                    break
                items.append(m2.group(2).strip())
                i += 1
            blocks.append({"type": "list", "ordered": ordered, "items": items})
            continue

        # Paragraph
        para_lines = [stripped]
        i += 1
        while i < len(lines):
            nxt = lines[i].strip()
            if not nxt or nxt.startswith(("#", "```", ">", "![")) or re.match(r"^(\s*[-*+]|\s*\d+\.)\s+", lines[i]):
                break
            if "|" in nxt and i + 1 < len(lines) and re.match(r"^\|?[\s:|-]+\|?$", lines[i + 1].strip()):
                break
            para_lines.append(nxt)
            i += 1
        blocks.append({"type": "paragraph", "text": " ".join(para_lines)})

    return blocks


def render_inline_runs(text: str, base_color: str = "1E293B", base_size: int = 21, mono: bool = False) -> str:
    # Split on **bold** and `code`
    tokens = re.split(r"(\*\*[^*]+\*\*|`[^`]+`)", text)
    xml_parts = []
    for tok in tokens:
        if not tok:
            continue
        bold = False
        is_code = mono
        val = tok
        if tok.startswith("**") and tok.endswith("**") and len(tok) > 4:
            bold = True
            val = tok[2:-2]
        elif tok.startswith("`") and tok.endswith("`") and len(tok) > 2:
            is_code = True
            val = tok[1:-1]

        font_xml = (
            '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Noto Sans Mono CJK SC"/>'
            if is_code
            else '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei"/>'
        )
        b_xml = "<w:b/>" if bold else ""
        shd_xml = '<w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>' if (is_code and not mono) else ""
        color_val = "0F172A" if is_code else base_color
        sz = base_size - 2 if (is_code and not mono) else base_size
        xml_parts.append(
            f'<w:r><w:rPr>{font_xml}{b_xml}<w:color w:val="{color_val}"/><w:sz w:val="{sz}"/><w:szCs w:val="{sz}"/>{shd_xml}</w:rPr>'
            f'<w:t xml:space="preserve">{escape(val)}</w:t></w:r>'
        )
    return "".join(xml_parts)


def build_docx(md_text: str, out_docx: Path, title: str = "", subtitle: str = "", base_dir: Path = Path(".")):
    blocks = parse_markdown_blocks(md_text)
    media_entries = []
    ext_set = set()
    body_xml = []

    if title:
        body_xml.append(
            f'<w:p><w:pPr><w:spacing w:before="120" w:after="80"/></w:pPr>'
            f'<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei"/>'
            f'<w:b/><w:color w:val="0F172A"/><w:sz w:val="44"/><w:szCs w:val="44"/></w:rPr>'
            f'<w:t>{escape(title)}</w:t></w:r></w:p>'
        )
    if subtitle:
        body_xml.append(
            f'<w:p><w:pPr><w:spacing w:before="0" w:after="200"/>'
            f'<w:pBdr><w:bottom w:val="single" w:sz="8" w:space="6" w:color="CBD5E1"/></w:pBdr></w:pPr>'
            f'<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei"/>'
            f'<w:color w:val="64748B"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr>'
            f'<w:t>{escape(subtitle)}</w:t></w:r></w:p>'
        )

    rid_counter = 2  # rId1 reserved for styles.xml
    doc_pr_id = 1

    for blk in blocks:
        btype = blk["type"]
        if btype == "heading":
            lvl = blk["level"]
            sizes = {1: 34, 2: 28, 3: 24, 4: 22}
            colors = {1: "0F172A", 2: "1E3A8A", 3: "334155", 4: "475569"}
            sz = sizes.get(lvl, 22)
            col = colors.get(lvl, "334155")
            body_xml.append(
                f'<w:p><w:pPr><w:spacing w:before="220" w:after="90"/><w:keepNext/></w:pPr>'
                f'<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei"/>'
                f'<w:b/><w:color w:val="{col}"/><w:sz w:val="{sz}"/><w:szCs w:val="{sz}"/></w:rPr>'
                f'<w:t>{escape(blk["text"])}</w:t></w:r></w:p>'
            )
        elif btype == "paragraph":
            runs = render_inline_runs(blk["text"])
            body_xml.append(f'<w:p><w:pPr><w:spacing w:before="40" w:after="110" w:line="320" w:lineRule="auto"/></w:pPr>{runs}</w:p>')
        elif btype == "quote":
            runs = render_inline_runs(blk["text"], base_color="334155", base_size=20)
            body_xml.append(
                f'<w:p><w:pPr><w:spacing w:before="80" w:after="120" w:line="300" w:lineRule="auto"/>'
                f'<w:ind w:left="360"/><w:shd w:val="clear" w:color="auto" w:fill="EFF6FF"/>'
                f'<w:pBdr><w:left w:val="single" w:sz="18" w:space="10" w:color="2563EB"/></w:pBdr></w:pPr>'
                f'{runs}</w:p>'
            )
        elif btype == "code":
            for idx, cline in enumerate(blk["text"].split("\n")):
                before = "80" if idx == 0 else "0"
                after = "100" if idx == len(blk["text"].split("\n")) - 1 else "0"
                runs = render_inline_runs(cline or " ", base_color="0F172A", base_size=18, mono=True)
                body_xml.append(
                    f'<w:p><w:pPr><w:spacing w:before="{before}" w:after="{after}" w:line="260" w:lineRule="auto"/>'
                    f'<w:ind w:left="240" w:right="240"/><w:shd w:val="clear" w:color="auto" w:fill="F8FAFC"/></w:pPr>{runs}</w:p>'
                )
        elif btype == "list":
            for idx, item in enumerate(blk["items"], start=1):
                prefix = f"{idx}. " if blk["ordered"] else "•  "
                runs = render_inline_runs(prefix + item)
                body_xml.append(
                    f'<w:p><w:pPr><w:spacing w:before="20" w:after="60" w:line="300" w:lineRule="auto"/>'
                    f'<w:ind w:left="360"/></w:pPr>{runs}</w:p>'
                )
        elif btype == "table":
            all_rows = [blk["header"], *blk["rows"]]
            col_count = max(len(r) for r in all_rows)
            col_width = max(1400, int(9000 / max(1, col_count)))
            grid_xml = "".join(f'<w:gridCol w:w="{col_width}"/>' for _ in range(col_count))
            rows_xml = []
            for r_idx, row in enumerate(all_rows):
                is_hdr = r_idx == 0
                fill = "1E293B" if is_hdr else ("F8FAFC" if r_idx % 2 == 1 else "FFFFFF")
                t_color = "FFFFFF" if is_hdr else "1E293B"
                cells_xml = []
                for c_idx in range(col_count):
                    cell_text = row[c_idx] if c_idx < len(row) else ""
                    runs = render_inline_runs(cell_text, base_color=t_color, base_size=19)
                    cells_xml.append(
                        f'<w:tc><w:tcPr><w:tcW w:w="{col_width}" w:type="dxa"/>'
                        f'<w:shd w:val="clear" w:color="auto" w:fill="{fill}"/>'
                        f'<w:tcMar><w:top w:w="90" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/>'
                        f'<w:left w:w="120" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tcMar></w:tcPr>'
                        f'<w:p><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr>{runs}</w:p></w:tc>'
                    )
                rows_xml.append(f'<w:tr>{"".join(cells_xml)}</w:tr>')
            body_xml.append(
                f'<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/>'
                f'<w:tblBorders><w:top w:val="single" w:sz="6" w:color="CBD5E1"/>'
                f'<w:bottom w:val="single" w:sz="6" w:color="CBD5E1"/>'
                f'<w:insideH w:val="single" w:sz="4" w:color="E2E8F0"/>'
                f'<w:left w:val="none"/><w:right w:val="none"/><w:insideV w:val="none"/></w:tblBorders></w:tblPr>'
                f'<w:tblGrid>{grid_xml}</w:tblGrid>{"".join(rows_xml)}</w:tbl>'
                f'<w:p><w:pPr><w:spacing w:before="0" w:after="100"/></w:pPr></w:p>'
            )
        elif btype == "image":
            img_path = Path(blk["path"])
            if not img_path.is_absolute():
                img_path = (base_dir / img_path).resolve()
            if img_path.is_file() and img_path.suffix.lower() in (".png", ".jpg", ".jpeg"):
                ext = img_path.suffix.lower().lstrip(".")
                if ext == "jpg":
                    ext = "jpeg"
                ext_set.add(ext)
                rid = f"rId{rid_counter}"
                rid_counter += 1
                media_name = f"image_{len(media_entries) + 1}.{ext}"
                media_entries.append((rid, media_name, img_path.read_bytes()))
                px_w, px_h = get_image_dimensions(img_path)
                max_emu_w = 5400000  # ~15 cm page content width
                cx = min(max_emu_w, px_w * 9525)
                cy = int(cx * (px_h / max(1, px_w)))
                alt = escape(blk["alt"] or img_path.name)
                body_xml.append(
                    f'<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="120" w:after="120"/></w:pPr>'
                    f'<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">'
                    f'<wp:extent cx="{cx}" cy="{cy}"/>'
                    f'<wp:docPr id="{doc_pr_id}" name="{alt}"/>'
                    f'<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
                    f'<pic:pic><pic:nvPicPr><pic:cNvPr id="{doc_pr_id}" name="{alt}"/><pic:cNvPicPr/></pic:nvPicPr>'
                    f'<pic:blipFill><a:blip r:embed="{rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
                    f'<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm>'
                    f'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>'
                    f'</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
                )
                doc_pr_id += 1
            else:
                body_xml.append(
                    f'<w:p><w:r><w:t>[Image missing or unsupported: {escape(blk["path"])}]</w:t></w:r></w:p>'
                )

    document_xml = (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:document xmlns:w="{W_NS}" xmlns:r="{R_NS}" xmlns:wp="{WP_NS}" xmlns:a="{A_NS}" xmlns:pic="{PIC_NS}">'
        f'<w:body>{"".join(body_xml)}'
        f'<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1260" w:bottom="1440" w:left="1260"/></w:sectPr>'
        f'</w:body></w:document>'
    )

    ext_types = ['<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
                 '<Default Extension="xml" ContentType="application/xml"/>']
    if "png" in ext_set:
        ext_types.append('<Default Extension="png" ContentType="image/png"/>')
    if "jpeg" in ext_set:
        ext_types.append('<Default Extension="jpeg" ContentType="image/jpeg"/>')

    content_types_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        + "".join(ext_types)
        + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
        + '</Types>'
    )

    root_rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
        '</Relationships>'
    )

    doc_rels = [
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    ]
    for rid, media_name, _ in media_entries:
        doc_rels.append(
            f'<Relationship Id="{rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/{media_name}"/>'
        )
    doc_rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + "".join(doc_rels)
        + '</Relationships>'
    )

    styles_xml = (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:styles xmlns:w="{W_NS}"><w:docDefaults><w:rPrDefault><w:rPr>'
        f'<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei"/>'
        f'<w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>'
    )

    out_docx.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out_docx, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types_xml)
        zf.writestr("_rels/.rels", root_rels_xml)
        zf.writestr("word/document.xml", document_xml)
        zf.writestr("word/styles.xml", styles_xml)
        zf.writestr("word/_rels/document.xml.rels", doc_rels_xml)
        for _, media_name, data in media_entries:
            zf.writestr(f"word/media/{media_name}", data)


def find_soffice() -> str | None:
    found = shutil.which("soffice") or shutil.which("libreoffice")
    if found:
        return found
    if os.name == "nt":
        for cand in (
            r"C:\Program Files\LibreOffice\program\soffice.exe",
            r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
        ):
            if os.path.isfile(cand):
                return cand
    else:
        # Ubuntu 22.04 apt / snap installs may not be on the sidecar's PATH.
        for cand in (
            "/usr/bin/soffice",
            "/usr/bin/libreoffice",
            "/usr/local/bin/soffice",
            "/snap/bin/libreoffice",
        ):
            if os.path.isfile(cand):
                return cand
    return None


def convert_to_pdf(docx_path: Path, pdf_out: Path) -> bool:
    soffice = find_soffice()
    if not soffice:
        return False
    out_dir = pdf_out.parent
    out_dir.mkdir(parents=True, exist_ok=True)
    res = subprocess.run(
        [soffice, "--headless", "--convert-to", "pdf", "--outdir", str(out_dir), str(docx_path)],
        capture_output=True,
        text=True,
        timeout=60,
    )
    generated = out_dir / (docx_path.stem + ".pdf")
    if res.returncode == 0 and generated.is_file():
        if generated.resolve() != pdf_out.resolve():
            shutil.move(str(generated), str(pdf_out))
        return True
    return False


def main() -> int:
    parser = argparse.ArgumentParser(description="Fleet local DOCX/PDF renderer")
    parser.add_argument("--input", required=True, help="Input Markdown file path (or '-' for stdin)")
    parser.add_argument("--out-docx", required=True, help="Output .docx file path")
    parser.add_argument("--out-pdf", default="", help="Optional output .pdf file path")
    parser.add_argument("--title", default="", help="Document cover title")
    parser.add_argument("--subtitle", default="", help="Document subtitle")
    parser.add_argument("--base-dir", default=".", help="Base directory for relative image paths")
    args = parser.parse_args()

    md_text = sys.stdin.read() if args.input == "-" else Path(args.input).read_text(encoding="utf8")
    out_docx = Path(args.out_docx).resolve()
    build_docx(md_text, out_docx, title=args.title, subtitle=args.subtitle, base_dir=Path(args.base_dir).resolve())

    pdf_ok = False
    resolved_pdf = ""
    if args.out_pdf:
        pdf_target = Path(args.out_pdf).resolve()
        pdf_ok = convert_to_pdf(out_docx, pdf_target)
        if pdf_ok:
            resolved_pdf = str(pdf_target)

    print(
        json.dumps(
            {
                "ok": True,
                "docx": str(out_docx),
                "pdf": resolved_pdf,
                "pdf_rendered": bool(pdf_ok),
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
