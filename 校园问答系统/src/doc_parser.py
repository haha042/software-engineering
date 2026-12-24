"""
Lightweight document parser supporting .txt, .md, .csv, and .docx natively
without requiring third-party C extensions.
"""

import csv
import io
import xml.etree.ElementTree as ET
import zipfile


def parse_uploaded_file(filename: str, raw_bytes: bytes) -> tuple[str, str]:
    """Return (file_type, extracted_text)."""
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else "txt"

    if ext in ("txt", "md", "markdown"):
        for encoding in ("utf-8", "utf-8-sig", "gb18030", "gbk"):
            try:
                return ext, raw_bytes.decode(encoding)
            except UnicodeDecodeError:
                continue
        return ext, raw_bytes.decode("utf-8", errors="ignore")

    if ext == "csv":
        text = None
        for encoding in ("utf-8-sig", "utf-8", "gb18030", "gbk"):
            try:
                text = raw_bytes.decode(encoding)
                break
            except UnicodeDecodeError:
                continue
        if text is None:
            text = raw_bytes.decode("utf-8", errors="ignore")
        reader = csv.reader(io.StringIO(text))
        rows = list(reader)
        if not rows:
            return "csv", ""
        headers = rows[0]
        lines = []
        for r in rows[1:]:
            pairs = [f"{h}: {v}" for h, v in zip(headers, r) if v.strip()]
            if pairs:
                lines.append(" | ".join(pairs))
        return "csv", "\n\n".join(lines)

    if ext == "docx":
        try:
            with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
                xml_content = zf.read("word/document.xml")
            root = ET.fromstring(xml_content)
            ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
            paragraphs = []
            for p in root.findall(".//w:p", ns):
                texts = [t.text for t in p.findall(".//w:t", ns) if t.text]
                if texts:
                    paragraphs.append("".join(texts))
            return "docx", "\n\n".join(paragraphs)
        except Exception as exc:
            raise ValueError(f"DOCX 文件解析失败: {exc}") from exc

    raise ValueError(f"暂不支持的文件格式: .{ext}（支持 .md / .txt / .csv / .docx）")
