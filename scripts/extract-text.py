#!/usr/bin/env python3
"""把用户发来的文档提取成纯文本，供 Claude 读取。

只做解析，不执行文件内容。输出最多 20 万字符，避免把超大表格塞进上下文。
用法：python -I extract-text.py <输入文件> <输出txt>
"""
from __future__ import annotations

import json
import os
import subprocess
import sys

MAX_CHARS = 200_000


def _read_text(path: str) -> str:
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        return f.read(MAX_CHARS)


def _docx(path: str) -> str:
    import docx

    document = docx.Document(path)
    parts: list[str] = [p.text for p in document.paragraphs if p.text.strip()]
    for table in document.tables:
        for row in table.rows:
            cells = [c.text.strip().replace("\n", " ") for c in row.cells]
            if any(cells):
                parts.append("\t".join(cells))
    return "\n".join(parts)


def _xlsx(path: str) -> str:
    import openpyxl

    workbook = openpyxl.load_workbook(path, read_only=True, data_only=True)
    parts: list[str] = []
    for sheet in workbook.worksheets:
        parts.append(f"### 工作表：{sheet.title}")
        for row in sheet.iter_rows(values_only=True):
            values = ["" if value is None else str(value) for value in row]
            if any(value.strip() for value in values):
                parts.append("\t".join(values))
    return "\n".join(parts)


def _xls(path: str) -> str:
    import xlrd

    workbook = xlrd.open_workbook(path, on_demand=True)
    parts: list[str] = []
    for sheet in workbook.sheets():
        parts.append(f"### 工作表：{sheet.name}")
        for row_index in range(sheet.nrows):
            values = [str(value) for value in sheet.row_values(row_index)]
            if any(value.strip() for value in values):
                parts.append("\t".join(values))
    return "\n".join(parts)


def _pdf(path: str) -> str:
    from pypdf import PdfReader

    reader = PdfReader(path)
    parts: list[str] = []
    for index, page in enumerate(reader.pages):
        parts.append(f"### 第 {index + 1} 页")
        parts.append(page.extract_text() or "")
    return "\n".join(parts)


def _doc(path: str) -> str:
    result = subprocess.run(
        ["antiword", path],
        capture_output=True,
        timeout=60,
        check=False,
    )
    if result.returncode != 0:
        raise RuntimeError("antiword 解析失败")
    return result.stdout.decode("utf-8", errors="replace")


def extract(path: str) -> str:
    ext = os.path.splitext(path)[1].lower()
    if ext == ".docx":
        return _docx(path)
    if ext == ".xlsx":
        return _xlsx(path)
    if ext == ".xls":
        return _xls(path)
    if ext == ".pdf":
        return _pdf(path)
    if ext == ".doc":
        return _doc(path)
    if ext in (
        ".txt", ".md", ".csv", ".tsv", ".json", ".log", ".xml",
        ".yaml", ".yml", ".ini", ".cfg", ".py", ".js", ".ts",
    ):
        return _read_text(path)
    return ""


def main() -> int:
    if len(sys.argv) != 3:
        print(json.dumps({"ok": False, "error": "usage"}))
        return 2

    source, output = sys.argv[1], sys.argv[2]
    try:
        text = (extract(source) or "").strip()
        if len(text) > MAX_CHARS:
            text = text[:MAX_CHARS] + "\n...(已截断)"
        if not text:
            text = "（没有提取到可读文本，可能是扫描件、图片型 PDF、加密文件或空文件。）"
        os.makedirs(os.path.dirname(output), exist_ok=True)
        with open(output, "w", encoding="utf-8") as f:
            f.write(text)
        print(json.dumps({"ok": True, "chars": len(text)}))
        return 0
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": type(exc).__name__}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
