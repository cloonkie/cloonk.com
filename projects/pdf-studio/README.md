# PDF Studio

A local, browser-based PDF + media toolkit, styled in the cloonk design system.
Modeled on the everyday jobs people open Acrobat for — but everything runs
client-side. **No account, no upload, no server.** A file dropped in never
leaves the browser tab.

Live: <https://cloonk.com/projects/pdf-studio/>

## Tools

| Tool | What it does |
| --- | --- |
| **Organize & view** | Render and read a PDF, search its text, drag pages to reorder, rotate or delete individual pages, then export a fresh PDF. Print the current arrangement. |
| **Merge** | Combine several PDFs *and* images into one file; drag the cards to set order. |
| **Split & extract** | Pull out custom page ranges (`1-3, 5, 8-10`), burst every page into its own file, or split into fixed-size chunks. Multi-file output comes back as a `.zip`. |
| **Compress** | Shrink a heavy/scanned PDF by re-rendering pages to JPEG at a chosen DPI and quality. Reports the before→after size. |
| **Watermark** | Stamp diagonal text (DRAFT, CONFIDENTIAL, …) across every page with adjustable opacity, size and angle. |
| **Page numbers** | Add numbers in several formats (`1`, `1 / N`, `Page 1 of N`) and any corner/center, with a custom start value. |
| **Metadata** | Read and rewrite title, author, subject and keywords. |
| **Images → PDF** | Turn JPG/PNG/WebP into a PDF, one image per page, with page-size and margin options. Drag to reorder. |
| **PDF → Images** | Render every page to PNG or JPEG at 1×/2×/3× and download as a `.zip`. |
| **Extract text** | Pull the selectable text layer out to `.txt` (scanned image-only PDFs have no text layer — that needs OCR, which this tool doesn't do). |
| **PDF → Word** | Rebuild a PDF as an editable `.docx`: paragraphs, headings, fonts, colours, bold/italic, underline, super/subscript, links, list indents, ruled tables (with merged cells and cell shading), two-column pages and figures. An "exact look" mode keeps each page as a picture instead. |
| **PDF → PowerPoint** | One slide per page. Editable mode lays real text boxes over a text-free picture of the page; exact mode uses pictures only. |
| **Word → PDF** | Lay out a `.docx` with selectable text: styles, numbering, tables, pictures, text boxes and shapes, headers/footers, page-number fields, footnotes. |
| **PowerPoint → PDF** | Draw every visible slide as vector content: master/layout inheritance, themes, preset + custom shapes, groups, connectors and arrowheads, gradients, cropped/transparent pictures, tables, SmartArt drawings. |
| **Image compressor** | Batch resize / re-quality / convert images to JPEG, WebP or PNG; download all as a `.zip`. |

## How it works

Pure front-end. No build step.

- **[pdf.js](https://github.com/mozilla/pdf.js)** — page rendering, text search, text extraction.
- **[pdf-lib](https://pdf-lib.js.org/)** — every structural edit: merge, split, copy/reorder/rotate/delete pages, embed images, draw watermarks and page numbers, read/write metadata.
- **[JSZip](https://stuk.github.io/jszip/)** — packaging multi-file output.
- **Canvas API** — image compression/conversion and PDF page rasterization.

All three libraries load from jsDelivr; once the page is cached it works offline.

### Office conversion

The converters in `convert/` load only when one of the Office tools runs.

- **PDF → Word / PowerPoint** read pdf.js' text layer and operator list. Pages are
  rendered with the text-drawing calls intercepted, which yields each glyph's colour
  and a text-free picture of the page. Everything else is read off that picture:
  figures by connected-component analysis, tables from rectangles whose sides are
  ruled (interior rules give the columns, rows and merges), and underlines from short
  rules sitting on a line's baseline. Output is written with
  [docx](https://docx.js.org/) and [PptxGenJS](https://gitbrent.github.io/PptxGenJS/).
- **Word → PDF** reads the OOXML parts directly (styles, numbering, theme, settings,
  headers/footers, footnotes) and lays the result out with
  [pdfmake](https://pdfmake.github.io/docs/). Shapes are drawn as SVG.
- **PowerPoint → PDF** draws each slide with pdf-lib: paths, shading gradients, clipped
  images and text laid out line by line.
- **Fonts**: Calibri, Cambria, Arial, Times New Roman and Courier New are replaced by
  Carlito, Caladea, Arimo, Tinos and Cousine, which have the same advance widths, so
  wrapping and pagination match. They are fetched from jsDelivr on first use and
  measured with [fontkit](https://github.com/foliojs/fontkit). pdf-lib's subsetter
  needed a patch: it writes short `loca` offsets but copied odd-length glyphs without
  padding, which made browsers reject the embedded fonts.
- **While a conversion runs** the page is held inert behind a progress message and a
  Cancel button; converters stop at the next page, slide or block. Word → PDF still has
  one unavoidable pause at the end (~0.3 s for a 13-page document) while pdfmake lays
  out the pages in a single synchronous pass.
- **Shapes** in Word → PDF and PowerPoint → PDF come from one geometry module: 129
  preset shapes with their adjust handles (callouts and other rare presets fall back to
  a close outline), custom geometry with guide formulas, and arrowheads.

```
projects/pdf-studio/
├── index.html            # shell: header, tool rail, panels
├── pdf-studio.css        # cloonk theme ramp + components
├── pdf-studio.js         # ES module — the tools and their panels
├── convert/
│   ├── shared.js         # lazy libraries, fonts, OOXML + colour helpers
│   ├── geometry.js       # DrawingML preset/custom shapes, arrowheads
│   ├── pdf-to-office.js  # PDF → .docx / .pptx
│   ├── docx-to-pdf.js    # .docx → PDF
│   └── pptx-to-pdf.js    # .pptx → PDF
└── README.md
```

## Honest limits (browser-only)

These were intentionally **not** built, because they can't be done well — or
at all — without a backend, and a server would break the "nothing leaves your
machine" guarantee that is the point of the tool:

- **OCR** (scanned image → searchable text)
- **Password encryption / decryption** (pdf-lib can't add a password)
- **E-signatures / signature workflows** (needs identity + a server)
- **AI summarize / chat / rewrite** (needs a model API)

Office conversion runs locally, covers Word and PowerPoint (not Excel), and has these
limits:

- PDF → Word rebuilds layout from positioned text. Tables are recovered when their
  cells are ruled; tables drawn with only horizontal rules (or none at all) come back
  as tab-aligned paragraphs, and so do complex magazine layouts and forms. Scanned
  pages have no text to rebuild (OCR is out of scope).
- Charts and Windows metafile (EMF/WMF) pictures can't be drawn in a browser and are
  left out. Every conversion lists what it skipped or approximated.
- Word → PDF has no text wrapping around floating pictures (objects in front of or
  behind text are placed exactly), lays multi-column sections out as one column, and
  collects footnotes at the end of the document.
- Fonts other than the five metric-compatible families are matched by style (serif,
  sans or mono), and scripts outside the bundled fonts (e.g. CJK, Arabic) may be
  missing.

The compressor is most effective on scans and image-heavy PDFs; a PDF that is
mostly vector text is already small and may not shrink (the tool says so when
that happens).
