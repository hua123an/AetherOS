"""Artifact inspection helper for the native benchmark solver."""
import pathlib
import sys
import zipfile
import xml.etree.ElementTree as ET

path = pathlib.Path(sys.argv[1])
suffix = path.suffix.lower()
if suffix in {".docx", ".pptx"}:
    with zipfile.ZipFile(path) as archive:
        names = ["word/document.xml"] if suffix == ".docx" else sorted(
            name for name in archive.namelist() if name.startswith("ppt/slides/slide") and name.endswith(".xml"))
        for name in names:
            root = ET.fromstring(archive.read(name))
            print("\n".join(node.text or "" for node in root.iter() if node.tag.endswith("}t")))
elif suffix == ".xlsx":
    import openpyxl
    workbook = openpyxl.load_workbook(path, read_only=True, data_only=True)
    for sheet in workbook:
        print(f"# {sheet.title}")
        for row in sheet.values:
            print("\t".join(str(value) if value is not None else "" for value in row))
elif suffix == ".pdf":
    import pdfplumber
    with pdfplumber.open(path) as document:
        for page in document.pages:
            print(page.extract_text() or "")
else:
    print(path.read_text(errors="replace"))
