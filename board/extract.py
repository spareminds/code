# Turns a fetched document into text, inside the compute sandbox. Run by the fetch tool with NAME set to the
# saved file in /work. PDFs become text page by page, spreadsheets become CSV sheet by sheet, Word files
# become paragraphs, and archives list their members and read each one the same way.
import csv, io, sys, zipfile, gzip

LIMIT = 3_000_000
out = io.StringIO()
size = 0


class Full(Exception):
    pass


def w(s):
    global size
    out.write(s)
    size += len(s)
    if size > LIMIT:
        raise Full


def rows_csv(rows):
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator='\n')
    n = 0
    for r in rows:
        r = list(r)
        while r and (r[-1] is None or r[-1] == ''):
            r.pop()
        writer.writerow(['' if v is None else v for v in r])
        n += 1
        if buf.tell() > 200_000:
            w(buf.getvalue()); buf.seek(0); buf.truncate()
    w(buf.getvalue())
    return n


def pdf(b, label):
    from pypdf import PdfReader
    r = PdfReader(io.BytesIO(b), strict=False)
    if r.is_encrypted:
        try:
            r.decrypt('')
        except Exception:
            w(f'[{label}: encrypted PDF; cannot read it]\n'); return
    w(f'[{label}: PDF, {len(r.pages)} pages]\n')
    for i, page in enumerate(r.pages, 1):
        try:
            t = page.extract_text() or ''
        except Exception as e:
            t = f'[page {i} could not be read: {e}]'
        w(f'\n=== page {i} ===\n{t.strip()}\n')


def xlsx(b, label):
    import openpyxl
    wb = openpyxl.load_workbook(io.BytesIO(b), read_only=True, data_only=True)
    w(f'[{label}: spreadsheet, sheets: {", ".join(wb.sheetnames)}]\n')
    for ws in wb.worksheets:
        w(f'\n=== sheet {ws.title} ===\n')
        rows_csv(ws.iter_rows(values_only=True))


def xls(b, label):
    import xlrd
    book = xlrd.open_workbook(file_contents=b, on_demand=True)
    w(f'[{label}: spreadsheet (xls), sheets: {", ".join(book.sheet_names())}]\n')
    for sh in book.sheets():
        w(f'\n=== sheet {sh.name} ===\n')
        def cell(c):
            if c.ctype == xlrd.XL_CELL_DATE:
                try:
                    return xlrd.xldate_as_datetime(c.value, book.datemode)
                except Exception:
                    return c.value
            return c.value
        rows_csv([cell(c) for c in row] for row in sh.get_rows())


def docx(z, label):
    import xml.etree.ElementTree as ET
    ns = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
    root = ET.fromstring(z.read('word/document.xml'))
    w(f'[{label}: Word document]\n')
    for p in root.iter(ns + 'p'):
        w(''.join(t.text or '' for t in p.iter(ns + 't')) + '\n')


def text(b, label):
    for enc in ('utf-8', 'cp1252'):
        try:
            w(b.decode(enc)); return
        except UnicodeDecodeError:
            pass


def read(b, label, depth=0):
    head = b[:8]
    try:
        if head.startswith(b'%PDF-'):
            pdf(b, label)
        elif head.startswith(b'PK\x03\x04'):
            z = zipfile.ZipFile(io.BytesIO(b))
            names = z.namelist()
            if 'xl/workbook.xml' in names:
                xlsx(b, label)
            elif 'word/document.xml' in names:
                docx(z, label)
            else:
                members = [i for i in z.infolist() if not i.is_dir()]
                w(f'[{label}: zip archive, {len(members)} files]\n')
                for i in members:
                    w(f'  {i.filename}  ({i.file_size:,} bytes)\n')
                if depth < 2:
                    for i in members:
                        w(f'\n##### {i.filename} #####\n')
                        read(z.read(i), i.filename, depth + 1)
        elif head.startswith(b'\xd0\xcf\x11\xe0'):
            xls(b, label)
        elif head[:2] == b'\x1f\x8b':
            read(gzip.decompress(b), label + ' (gunzipped)', depth + 1)
        elif b'\x00' in b[:4096]:
            w(f'[{label}: binary file of {len(b):,} bytes that this reader does not understand]\n')
        else:
            text(b, label)
    except Full:
        raise
    except Exception as e:
        w(f'[{label}: could not be read: {type(e).__name__}: {e}]\n')


try:
    read(open('/work/' + NAME, 'rb').read(), NAME)
except Full:
    out.write(f'\n[stopped: the text is longer than {LIMIT:,} characters; read the saved file with compute for the rest]\n')
open('/work/out/text.txt', 'w').write(out.getvalue())
print(size)
