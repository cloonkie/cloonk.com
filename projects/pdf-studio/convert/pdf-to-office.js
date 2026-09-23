/* ============================================================
   PDF Studio — convert/pdf-to-office.js
   PDF → Word (.docx) and PDF → PowerPoint (.pptx).

   Two modes for each:
   · editable — text is rebuilt from pdf.js' text layer: fonts,
     sizes, colours, bold/italic, super/subscript and links.
     Word gets flowing paragraphs (headings, indents, two-column
     pages, tab-aligned rows) with figures as pictures;
     PowerPoint gets positioned text boxes over a text-free
     picture of the page, so shapes and photos stay put.
   · exact    — every page becomes a full-bleed picture. Looks
     identical, but the text can't be edited.
   ============================================================ */

import {
  pdfjsLib, loadLib, fontKeyFor, fontLineFactor, rgbToHex,
  canvasToBytes, bytesToDataUrl, yieldToUi, checkAbort,
} from './shared.js';

const PX_PER_PT = 96 / 72;     // docx sizes images in CSS pixels
const TWIPS = 20;              // twips per point
const MAX_TWIPS = 31680;       // Word's 22-inch page limit

async function openPdf(bytes) {
  try {
    return await pdfjsLib.getDocument({ data: bytes.slice(0), fontExtraProperties: true }).promise;
  } catch (e) {
    if (e?.name === 'PasswordException') throw new Error('This PDF is password-protected — remove the password first');
    throw new Error("Couldn't read that PDF");
  }
}

const percentile = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))];
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const spread = (a) => (a.length ? Math.max(...a) - Math.min(...a) : 0);

/* ── rendering with glyph capture ───────────────────────────
   pdf.js paints ordinary text with fillText/strokeText. Hooking
   those while a page renders tells us where each glyph lands and
   in what colour — and with `hideText` they're recorded but not
   painted, leaving a text-free picture of the page. */
async function renderPage(page, scale, hideText) {
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: hideText });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const glyphs = [];          // paints on the page canvas: { x, y, color }
  let groupGlyphs = 0;        // paints inside transparency groups (scratch canvases)
  const proto = CanvasRenderingContext2D.prototype;
  const { fillText, strokeText } = proto;
  const hook = (orig, styleKey) => function (text, x, y, ...rest) {
    if (this.canvas === canvas) {
      const m = this.getTransform();
      glyphs.push({ x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f, color: this[styleKey] });
    } else if (this.canvas.width > 16) {
      groupGlyphs++;
    }
    if (!hideText) return orig.call(this, text, x, y, ...rest);
  };
  proto.fillText = hook(fillText, 'fillStyle');
  proto.strokeText = hook(strokeText, 'strokeStyle');
  try {
    await page.render({ canvasContext: ctx, viewport }).promise;
  } finally {
    proto.fillText = fillText;
    proto.strokeText = strokeText;
  }
  return { canvas, viewport, glyphs, groupGlyphs };
}
const freeCanvas = (c) => { if (c) c.width = c.height = 0; };

function glyphFinder(glyphs) {
  const CELL = 4, grid = new Map();
  for (const g of glyphs) {
    const k = Math.floor(g.x / CELL) + ',' + Math.floor(g.y / CELL);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(g);
  }
  return (x, y, tol) => {
    let best = null, bestD = tol * tol;
    const r = Math.ceil(tol / CELL), cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
    for (let i = -r; i <= r; i++) {
      for (let j = -r; j <= r; j++) {
        for (const g of grid.get((cx + i) + ',' + (cy + j)) || []) {
          const d = (g.x - x) ** 2 + (g.y - y) ** 2;
          if (d <= bestD) { bestD = d; best = g; }
        }
      }
    }
    return best;
  };
}

function cssToHex(c) {
  if (typeof c !== 'string') return null;
  if (/^#[0-9a-f]{6}$/i.test(c)) return c.slice(1).toUpperCase();
  const m = c.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
  return m ? rgbToHex(+m[1], +m[2], +m[3]) : null;
}

/* ── fonts: "ABCDEF+TimesNewRomanPS-BoldMT" → Times New Roman, bold ── */
const FONT_ALIASES = [
  [/^(cmr|cmbx|cmti|cmsl|lmroman|nimbusrom|stix|txr|ptm|utm|times)/i, 'Times New Roman'],
  [/^(cmss|lmsans|nimbussan|helvetica|phv|uhv)/i, 'Arial'],
  [/^(cmtt|lmmono|nimbusmon|pcr|courier)/i, 'Courier New'],
];
function describeFont(page, fontName, style) {
  let raw = '', bold = false, italic = false, serif = false, mono = false;
  try {
    if (page.commonObjs.has(fontName)) {
      const f = page.commonObjs.get(fontName);
      raw = f.name || '';
      bold = !!(f.bold || f.black);
      italic = !!f.italic;
      serif = !!f.isSerifFont;
      mono = !!f.isMonospace;
    }
  } catch { /* font not resolved — fall back to the generic family */ }
  const generic = style?.fontFamily || '';
  const name = raw.replace(/^[A-Z]{6}\+/, '');
  if (/bold|black|heavy|semibold|demi/i.test(name)) bold = true;
  if (/italic|oblique/i.test(name)) italic = true;

  let family = '';
  for (const [re, fam] of FONT_ALIASES) if (re.test(name)) { family = fam; break; }
  if (!family && name) {
    const [head, styleBits = ''] = name.split(/[-,_]/);
    let base = head.replace(/(PSMT|PS|MT)$/, '');
    base = base.replace(/(Bold|Italic|Oblique|Regular|Semibold|SemiBold|Medium|Light|Black|Heavy|Book)+$/, '') || base;
    family = base.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').trim();
    if (family === 'Calibri' && /^Light/i.test(styleBits)) family = 'Calibri Light';
  }
  if (!/[a-z]{3}/i.test(family) || /^(T3|Type3|F\d)/.test(family)) {
    family = mono || /monospace/.test(generic) ? 'Courier New'
      : serif || /^serif/.test(generic) ? 'Times New Roman' : 'Arial';
  }
  return { family, bold, italic };
}

/* symbol-font bullets live in the private use area */
const PUA_BULLETS = { '\uf0b7': '•', '\uf0a7': '▪', '\uf076': '❖', '\uf0d8': '➢', '\uf0fc': '✓', '\uf06e': '■', '\uf0a8': '•' };
const cleanText = (s) => s
  .replace(/[\uf0a7\uf0a8\uf0b7\uf076\uf0d8\uf0fc\uf06e]/g, ch => PUA_BULLETS[ch])
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '');

/* ── picture placements from the operator list ───────────────── */
const mulMatrix = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
function imageBoxes({ fnArray, argsArray }, vp) {
  const OPS = pdfjsLib.OPS;
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [], boxes = [];
  const unitSquare = (m) => {
    const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) =>
      vp.convertToViewportPoint(m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]));
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    const b = {
      x0: Math.max(0, Math.min(...xs)), y0: Math.max(0, Math.min(...ys)),
      x1: Math.min(vp.width, Math.max(...xs)), y1: Math.min(vp.height, Math.max(...ys)),
    };
    if (b.x1 - b.x0 >= 4 && b.y1 - b.y0 >= 4) boxes.push(b);
  };
  for (let i = 0; i < fnArray.length; i++) {
    const args = argsArray[i];
    switch (fnArray[i]) {
      case OPS.save: stack.push(ctm); break;
      case OPS.restore: ctm = stack.pop() || ctm; break;
      case OPS.transform: ctm = mulMatrix(ctm, args); break;
      case OPS.paintFormXObjectBegin: stack.push(ctm); if (args[0]) ctm = mulMatrix(ctm, args[0]); break;
      case OPS.paintFormXObjectEnd: ctm = stack.pop() || ctm; break;
      case OPS.beginGroup: stack.push(ctm); if (args[0]?.matrix) ctm = mulMatrix(ctm, args[0].matrix); break;
      case OPS.endGroup: ctm = stack.pop() || ctm; break;
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject: unitSquare(ctm); break;
      case OPS.paintInlineImageXObjectGroup:
        for (const e of args[1] || []) unitSquare(mulMatrix(ctm, e.transform));
        break;
      case OPS.paintImageXObjectRepeat: {
        const [, sx, sy, pos] = args;
        for (let k = 0; k < pos.length; k += 2) unitSquare(mulMatrix(ctm, [sx, 0, 0, sy, pos[k], pos[k + 1]]));
        break;
      }
    }
  }
  return boxes;
}

/* ── read one page: text items, links, picture boxes, render ── */
async function readPage(page, { scale, hideText, wantImages }) {
  const vp = page.getViewport({ scale: 1 });
  const [tc, annots, opList] = await Promise.all([
    page.getTextContent(),
    page.getAnnotations().catch(() => []),
    wantImages ? page.getOperatorList({ annotationMode: pdfjsLib.AnnotationMode.DISABLE }) : null,
  ]);
  const render = await renderPage(page, scale, hideText);

  const find = glyphFinder(render.glyphs);
  const items = [];
  for (const it of tc.items) {
    if (!it.str || !it.transform) continue;
    const str = cleanText(it.str);
    if (!str.trim()) continue;          // pdf.js' synthetic spaces overlap the next word; gaps are measured instead
    const [a, b, c, d, e, f] = it.transform;
    const size = Math.hypot(c, d) || Math.hypot(a, b);
    if (size < 1) continue;
    const dl = Math.hypot(a, b) || 1;
    const [x0, y0] = vp.convertToViewportPoint(e, f);
    const [xd, yd] = vp.convertToViewportPoint(e + (a / dl) * size, f + (b / dl) * size);
    const angle = Math.atan2(yd - y0, xd - x0);
    const style = tc.styles[it.fontName];

    // colour: the glyph painted at (or just after) the item's origin
    let glyph = null;
    const [gx, gy] = render.viewport.convertToViewportPoint(e, f);
    const em = size * render.viewport.scale;
    for (const t of [0, 0.3, 0.6, 1]) {
      glyph = find(gx + Math.cos(angle) * em * t, gy + Math.sin(angle) * em * t, Math.max(2, em * 0.2));
      if (glyph) break;
    }
    items.push({
      str, x0, y0, angle, size,
      width: Math.abs(it.width) || str.length * size * 0.5,
      ascent: style?.ascent > 0 ? style.ascent : 0.8,
      descent: style?.descent < 0 ? -style.descent : 0.2,
      font: describeFont(page, it.fontName, style),
      color: glyph ? cssToHex(glyph.color) : null,
      painted: !!glyph,
    });
  }

  const links = [];
  for (const an of annots) {
    if (an.subtype !== 'Link' || !an.url || !an.rect) continue;
    const r = vp.convertToViewportRectangle(an.rect);
    links.push({ x0: Math.min(r[0], r[2]), y0: Math.min(r[1], r[3]), x1: Math.max(r[0], r[2]), y1: Math.max(r[1], r[3]), url: an.url });
  }
  const images = opList ? imageBoxes(opList, vp) : [];
  return { width: vp.width, height: vp.height, items, links, images, render };
}

/* item centre in page coordinates */
function itemCenter(it) {
  const cos = Math.cos(it.angle), sin = Math.sin(it.angle);
  const u = it.width / 2, v = -it.size * 0.3;
  return [it.x0 + u * cos - v * sin, it.y0 + u * sin + v * cos];
}

/* ── text reconstruction ─────────────────────────────────────
   Items (pdf.js order ≈ reading order) → lines → styled runs.
   Each item is expressed in its own text-direction frame:
   u runs along the baseline, v is the baseline offset.        */
function toLines(items, { splitGap, tabGap, links }) {
  const lines = [];
  let cur = null;
  for (const it of items) {
    const cos = Math.cos(it.angle), sin = Math.sin(it.angle);
    const u0 = it.x0 * cos + it.y0 * sin;
    const tok = { ...it, src: it, u0, u1: u0 + it.width, v: -it.x0 * sin + it.y0 * cos };
    if (cur && Math.abs(it.angle - cur.angle) < 0.02) {
      const big = Math.max(cur.size, it.size), small = Math.min(cur.size, it.size);
      const dv = Math.abs(tok.v - cur.v);
      const gap = tok.u0 - cur.u1;
      const script = small < big * 0.85 && dv < big * 0.6;
      if ((dv <= big * 0.35 || script) && gap > -big * 0.6 && gap < splitGap * big) {
        cur.tokens.push(tok);
        cur.u1 = Math.max(cur.u1, tok.u1);
        if (it.size > cur.size) { cur.size = it.size; cur.v = tok.v; }
        continue;
      }
    }
    cur = { angle: it.angle, size: it.size, v: tok.v, u1: tok.u1, tokens: [tok] };
    lines.push(cur);
  }
  for (const ln of lines) finishLine(ln, tabGap, links);
  return lines;
}

const MARKER_RE = /^(?:[•●○◦▪■□►▸‣⁃❖➢✓\-–—*]|\(?\d{1,3}[.)]|\(?[a-zA-Z][.)]|\(?[ivxIVX]{1,4}[.)])$/;

function finishLine(ln, tabGap, links) {
  const cos = Math.cos(ln.angle), sin = Math.sin(ln.angle);
  const main = ln.tokens.reduce((m, t) => (t.size > m.size ? t : m));
  ln.size = main.size; ln.v = main.v;
  ln.ascent = main.ascent; ln.descent = main.descent;
  ln.u0 = Math.min(...ln.tokens.map(t => t.u0));
  ln.u1 = Math.max(...ln.tokens.map(t => t.u1));
  ln.runs = [];
  ln.tabs = [];
  let prev = null;
  for (const t of ln.tokens) {
    let text = t.str;
    if (prev) {
      const gap = t.u0 - prev.u1;
      const spaced = /\s$/.test(prev.str) || /^\s/.test(text);
      if (gap > ln.size * tabGap && text.trim()) { text = '\t' + text.trimStart(); ln.tabs.push(t.u0); }
      else if (!spaced && gap > ln.size * 0.12) text = ' ' + text;
    }
    let script = null;
    if (t.size < ln.size * 0.85 && Math.abs(t.v - ln.v) > ln.size * 0.12) script = t.v < ln.v ? 'super' : 'sub';
    const cu = (t.u0 + t.u1) / 2, cv = t.v - t.size * 0.3;
    const x = cu * cos - cv * sin, y = cu * sin + cv * cos;
    const link = links.find(l => x >= l.x0 && x <= l.x1 && y >= l.y0 && y <= l.y1)?.url || null;
    const run = {
      text, family: t.font.family, bold: t.font.bold, italic: t.font.italic,
      color: t.color, size: script ? ln.size : t.size, script, link,
      underline: !!t.underline, strike: !!t.strike,
    };
    const last = ln.runs[ln.runs.length - 1];
    if (last && sameStyle(last, run)) last.text += run.text;
    else ln.runs.push(run);
    prev = t;
  }
  ln.runs.forEach((r, i) => { if (i > 0 && /\t$/.test(ln.runs[i - 1].text)) r.text = r.text.trimStart(); });
  ln.runs = ln.runs.filter(r => r.text);
  ln.text = ln.runs.map(r => r.text).join('');

  // list marker: a lone bullet / "1." item followed by the text
  const solid = ln.tokens.filter(t => t.str.trim());
  const first = solid[0], next = solid[1];
  ln.marker = false; ln.textStart = ln.u0;
  if (first && next && MARKER_RE.test(first.str.trim()) && next.u0 - first.u1 > ln.size * 0.08) {
    ln.marker = true; ln.textStart = next.u0;
  } else if (first) {
    const m = first.str.match(/^(\s*(?:[•●▪◦➢✓]|\(?\d{1,3}[.)])\s+)\S/);
    if (m) { ln.marker = true; ln.textStart = first.u0 + first.width * (m[1].length / first.str.length); }
  }
  const wordTok = (ln.marker && next) || first || ln.tokens[0];
  const w = wordTok.str.match(/^\s*\S+/);
  ln.firstWord = wordTok.width * (w ? w[0].length / Math.max(1, wordTok.str.length) : 1);
}

const sameStyle = (a, b) =>
  a.family === b.family && a.bold === b.bold && a.italic === b.italic && a.color === b.color &&
  Math.abs(a.size - b.size) < 0.3 && a.script === b.script && a.link === b.link &&
  a.underline === b.underline && a.strike === b.strike;

function lineBox(ln) {
  const top = ln.v - ln.size * ln.ascent, bottom = ln.v + ln.size * ln.descent;
  if (Math.abs(ln.angle) < 0.02) return { x0: ln.u0, x1: ln.u1, y0: top, y1: bottom };
  const cos = Math.cos(ln.angle), sin = Math.sin(ln.angle);
  const pts = [[ln.u0, top], [ln.u1, top], [ln.u0, bottom], [ln.u1, bottom]].map(([u, v]) => [u * cos - v * sin, u * sin + v * cos]);
  return { x0: Math.min(...pts.map(p => p[0])), x1: Math.max(...pts.map(p => p[0])), y0: Math.min(...pts.map(p => p[1])), y1: Math.max(...pts.map(p => p[1])) };
}
const overlapArea = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
const boxArea = (b) => (b.x1 - b.x0) * (b.y1 - b.y0);

/* ── ruling lines ────────────────────────────────────────────
   Long runs of dark pixels on the text-free render are rules:
   table gridlines, underlines and borders. Runs one or two pixels
   apart belong to the same (thick) rule and are merged.          */
function findRules(data, width, height, s) {
  const MIN = Math.max(4, Math.round(7 * s));   // short pieces matter: underlines break around descenders
  const dark = (i) => data[i] < 205 || data[i + 1] < 205 || data[i + 2] < 205;
  const hex = (i) => rgbToHex(data[i], data[i + 1], data[i + 2]);
  const h = [], v = [];
  for (let y = 0; y < height; y++) {
    let start = -1;
    for (let x = 0; x <= width; x++) {
      const on = x < width && dark((y * width + x) * 4);
      if (on && start < 0) start = x;
      else if (!on && start >= 0) {
        if (x - start >= MIN) h.push({ at: y / s, from: start / s, to: x / s, color: hex((y * width + ((start + x) >> 1)) * 4) });
        start = -1;
      }
    }
  }
  for (let x = 0; x < width; x++) {
    let start = -1;
    for (let y = 0; y <= height; y++) {
      const on = y < height && dark((y * width + x) * 4);
      if (on && start < 0) start = y;
      else if (!on && start >= 0) {
        if (y - start >= MIN) v.push({ at: x / s, from: start / s, to: y / s, color: hex((((start + y) >> 1) * width + x) * 4) });
        start = -1;
      }
    }
  }
  return { h: mergeRules(h), v: mergeRules(v) };
}
function mergeRules(rules) {
  const out = [];
  let active = [];                                  // merged rules still within reach of the sweep
  for (const r of rules.sort((a, b) => a.at - b.at || a.from - b.from)) {
    if (active.length && active[0].at < r.at - 1.6) active = active.filter(o => o.at >= r.at - 1.6);
    const near = active.find(o => r.from <= o.to + 2 && r.to >= o.from - 2);
    if (near) {
      near.from = Math.min(near.from, r.from);
      near.to = Math.max(near.to, r.to);
      near.weight++;
    } else {
      const fresh = { ...r, weight: 1 };
      out.push(fresh);
      active.push(fresh);
    }
  }
  return out.filter(r => r.weight <= 5);            // thicker than a rule: a filled block or artwork
}

/* ── ruled tables ────────────────────────────────────────────
   A table is a rectangle whose four sides are ruled. Interior
   rules give the column and row boundaries; a missing interior
   rule means the cells either side of it are merged.            */
function detectTables(rules, items, pg) {
  const tables = [];
  const covers = (rule, a, b) => rule.from <= a + 3 && rule.to >= b - 3;
  const spans = (list, at, a, b) => list.some(r => Math.abs(r.at - at) <= 3 && covers(r, a, b));
  const used = new Set();
  const GRID = 22;                                     // only long rules bound a table
  const long = { h: rules.h.filter(r => r.to - r.from >= GRID), v: rules.v.filter(r => r.to - r.from >= GRID) };
  const byPos = [...long.h].sort((a, b) => a.at - b.at);
  for (const top of byPos) {
    // farthest rule first, so the whole grid wins over one of its rows
    for (const bottom of [...byPos].reverse()) {
      if (bottom.at - top.at < 22 || used.has(top) || used.has(bottom)) continue;
      const left = long.v.find(r => Math.abs(r.at - top.from) <= 4 && covers(r, top.at, bottom.at));
      const right = long.v.find(r => Math.abs(r.at - top.to) <= 4 && covers(r, top.at, bottom.at));
      if (!left || !right || right.at - left.at < 60) continue;
      if (!covers(bottom, left.at, right.at)) continue;
      const box = { x0: left.at, y0: top.at, x1: right.at, y1: bottom.at };
      if (tables.some(t => overlapArea(t.box, box) > 0)) continue;

      const inside = (list, lo, hi, minLen) => [...new Set(list
        .filter(r => r.at > lo + 3 && r.at < hi - 3 && r.to - r.from >= minLen)
        .map(r => Math.round(r.at * 2) / 2))].sort((a, b) => a - b);
      const xs = [left.at, ...inside(long.v.filter(r => r.from < box.y1 - 3 && r.to > box.y0 + 3), box.x0, box.x1, (box.y1 - box.y0) * 0.25), right.at];
      const ys = [top.at, ...inside(long.h.filter(r => r.from < box.x1 - 3 && r.to > box.x0 + 3), box.y0, box.y1, (box.x1 - box.x0) * 0.25), bottom.at];
      if (xs.length < 3 && ys.length < 3) continue;                       // a plain box, not a grid

      const cells = [];
      const taken = new Set();
      for (let r = 0; r < ys.length - 1; r++) {
        for (let c = 0; c < xs.length - 1; c++) {
          if (taken.has(r + ':' + c)) continue;
          let colSpan = 1, rowSpan = 1;
          while (c + colSpan < xs.length - 1 && !spans(long.v, xs[c + colSpan], ys[r], ys[r + 1])) colSpan++;
          while (r + rowSpan < ys.length - 1 && !spans(long.h, ys[r + rowSpan], xs[c], xs[c + colSpan])) rowSpan++;
          for (let i = 0; i < rowSpan; i++) for (let j = 0; j < colSpan; j++) taken.add((r + i) + ':' + (c + j));
          cells.push({ r, c, colSpan, rowSpan, box: { x0: xs[c], y0: ys[r], x1: xs[c + colSpan], y1: ys[r + rowSpan] }, items: [] });
        }
      }
      // fill cells from individual text items: a row of a table is one "line"
      for (const it of items) {
        const [cx, cy] = itemCenter(it);
        const cell = cells.find(x => cx >= x.box.x0 - 1 && cx <= x.box.x1 + 1 && cy >= x.box.y0 - 1 && cy <= x.box.y1 + 1);
        if (cell) cell.items.push(it);
      }
      const filled = cells.filter(x => x.items.length).length;
      if (filled < 3 || filled < cells.length * 0.35) continue;           // ruled art, not a table
      if (pg.figures?.some(f => overlapArea(f, box) > boxArea(box) * 0.5)) continue;
      used.add(top); used.add(bottom);
      tables.push({ box, xs, ys, cells, border: top.color });
    }
  }
  return tables;
}

/* Underlines and strikethroughs are drawn as rules, not text styling:
   a short rule that sits just under (or through) a run of text is one. */
function markDecorations(items, rules, tables, figures) {
  const inTable = (r) => tables.some(t => r.at >= t.box.y0 - 2 && r.at <= t.box.y1 + 2 && r.to > t.box.x0 && r.from < t.box.x1);
  // lines belonging to artwork sit inside a figure and are not text decorations
  const inFigure = (r) => figures.some(f => r.at >= f.y0 - 2 && r.at <= f.y1 + 2 && r.to > f.x0 - 2 && r.from < f.x1 + 2);
  // an edge of a box around the text, not an underline: a vertical rule meets one of its ends
  const boxEdge = (r) => rules.v.some(v => (Math.abs(v.at - r.from) <= 2.5 || Math.abs(v.at - r.to) <= 2.5) && v.from <= r.at + 2 && v.to >= r.at - 2);
  // browsers break underlines around descenders, so close segments are joined first
  const candidates = [];
  for (const r of rules.h.filter(x => !inTable(x) && !inFigure(x) && !boxEdge(x)).sort((a, b) => a.at - b.at || a.from - b.from)) {
    const prev = candidates[candidates.length - 1];
    if (prev && Math.abs(prev.at - r.at) <= 1 && r.from <= prev.to + 8) prev.to = Math.max(prev.to, r.to);
    else candidates.push({ at: r.at, from: r.from, to: r.to });
  }
  if (!candidates.length) return;
  // a rule wider than the line it sits under is a border, not a decoration
  const extent = new Map();
  const key = (it) => Math.round(it.y0 * 2) / 2;
  for (const it of items) {
    if (Math.abs(it.angle) > 0.02 || !it.str.trim()) continue;
    const e = extent.get(key(it)) || [Infinity, -Infinity];
    extent.set(key(it), [Math.min(e[0], it.x0), Math.max(e[1], it.x0 + it.width)]);
  }
  const buckets = new Map();                    // rules by whole point, so each item checks only nearby ones
  for (const r of candidates) {
    const b = Math.floor(r.at);
    if (!buckets.has(b)) buckets.set(b, []);
    buckets.get(b).push(r);
  }
  for (const it of items) {
    if (Math.abs(it.angle) > 0.02 || !it.str.trim()) continue;
    const x0 = it.x0, x1 = it.x0 + it.width;
    const [lineX0, lineX1] = extent.get(key(it)) || [x0, x1];
    const slack = it.size * 0.8;
    for (let b = Math.floor(it.y0 - it.size * 0.6); b <= Math.ceil(it.y0 + it.size * 0.35); b++) {
      for (const r of buckets.get(b) || []) {
        if (r.from < lineX0 - slack || r.to > lineX1 + slack) continue;
        if (Math.min(r.to, x1) - Math.max(r.from, x0) < (x1 - x0) * 0.55) continue;
        const dy = r.at - it.y0;
        if (dy > -it.size * 0.06 && dy < it.size * 0.3) it.underline = true;
        else if (dy < -it.size * 0.15 && dy > -it.size * 0.55) it.strike = true;
      }
    }
  }
}

/* ── figures ─────────────────────────────────────────────────
   Everything painted on the text-free render is graphics. Ink is
   gathered on a 3 pt grid, nearby marks are bridged, and each
   connected region is classified: pictures and drawings become
   figures; rules, shaded text panels and ruled tables stay text.
   Tiny round marks just left of a line are list bullets.        */
function findGraphics(pg, lines) {
  const { canvas, viewport } = pg.render;
  const s = viewport.scale, S = 3;
  const cw = Math.ceil(pg.width / S), ch = Math.ceil(pg.height / S);
  const ink = new Uint8Array(cw * ch);
  const { data, width, height } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  const rules = findRules(data, width, height, s);
  const sample = (x, y) => {
    const i = ((Math.round(y * s) * width) + Math.round(x * s)) * 4;
    return i >= 0 && i < data.length ? [data[i], data[i + 1], data[i + 2]] : [255, 255, 255];
  };
  const k = 1 / (s * S);
  for (let y = 0; y < height; y++) {
    const row = Math.min(ch - 1, (y * k) | 0) * cw;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (data[i] < 235 || data[i + 1] < 235 || data[i + 2] < 235) ink[row + Math.min(cw - 1, (x * k) | 0)] = 1;
    }
  }
  for (const b of pg.images) {
    for (let y = Math.floor(b.y0 / S); y < Math.ceil(b.y1 / S) && y < ch; y++) {
      for (let x = Math.floor(b.x0 / S); x < Math.ceil(b.x1 / S) && x < cw; x++) ink[y * cw + x] = 1;
    }
  }
  // bridge gaps of up to two cells (≈6 pt)
  const R = 1, grownH = new Uint8Array(cw * ch), grown = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) {
    let last = -99;
    for (let x = 0; x < cw; x++) if (ink[y * cw + x]) last = x; else if (x - last <= R) grownH[y * cw + x] = 1;
    last = 99999;
    for (let x = cw - 1; x >= 0; x--) if (ink[y * cw + x]) last = x; else if (last - x <= R) grownH[y * cw + x] = 1;
    for (let x = 0; x < cw; x++) if (ink[y * cw + x]) grownH[y * cw + x] = 1;
  }
  for (let x = 0; x < cw; x++) {
    let last = -99;
    for (let y = 0; y < ch; y++) if (grownH[y * cw + x]) { last = y; grown[y * cw + x] = 1; } else if (y - last <= R) grown[y * cw + x] = 1;
    last = 99999;
    for (let y = ch - 1; y >= 0; y--) if (grownH[y * cw + x]) last = y; else if (last - y <= R) grown[y * cw + x] = 1;
  }
  const components = (mask) => {
    const seen = new Uint8Array(cw * ch), out = [];
    for (let start = 0; start < cw * ch; start++) {
      if (!mask[start] || seen[start]) continue;
      const stack = [start];
      seen[start] = 1;
      let x0 = cw, y0 = ch, x1 = -1, y1 = -1, cells = 0;
      while (stack.length) {
        const idx = stack.pop();
        const x = idx % cw, y = (idx / cw) | 0;
        if (ink[idx]) {
          cells++;
          if (x < x0) x0 = x; if (x > x1) x1 = x;
          if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
        if (x > 0 && mask[idx - 1] && !seen[idx - 1]) { seen[idx - 1] = 1; stack.push(idx - 1); }
        if (x < cw - 1 && mask[idx + 1] && !seen[idx + 1]) { seen[idx + 1] = 1; stack.push(idx + 1); }
        if (y > 0 && mask[idx - cw] && !seen[idx - cw]) { seen[idx - cw] = 1; stack.push(idx - cw); }
        if (y < ch - 1 && mask[idx + cw] && !seen[idx + cw]) { seen[idx + cw] = 1; stack.push(idx + cw); }
      }
      if (cells) out.push({ x0: x0 * S, y0: y0 * S, x1: (x1 + 1) * S, y1: (y1 + 1) * S, inkRatio: cells / ((x1 - x0 + 1) * (y1 - y0 + 1)) });
    }
    return out;
  };

  const figures = [], bullets = [];
  // bullet dots drawn as shapes (common in browser-printed PDFs): tiny marks just left of a line
  for (const c of components(ink)) {
    const w = c.x1 - c.x0, h = c.y1 - c.y0;
    if (w > 9 || h > 9 || Math.abs(w - h) > 3) continue;
    const cy = (c.y0 + c.y1) / 2;
    const host = lines.find(l => Math.abs(l.angle) < 0.02 && cy > l.v - l.size * 0.8 && cy < l.v + l.size * 0.1 &&
      l.u0 - c.x1 > -1 && l.u0 - c.x1 < l.size * 2.5);
    if (host && !MARKER_RE.test(host.tokens[0].str.trim())) bullets.push({ c, host });
  }

  const pageArea = pg.width * pg.height;
  const boxes = lines.map(l => ({ l, b: lineBox(l) }));
  const classify = (c, mayCarve) => {
    const w = c.x1 - c.x0, h = c.y1 - c.y0;
    const area = w * h;
    if (w < 20 || h < 20) return;                                     // bullets, rules, underlines, table borders
    const isPicture = pg.images.some(b => overlapArea(b, c) > area * 0.5);
    const inside = boxes.filter(({ b }) => overlapArea(b, c) > boxArea(b) * 0.5);
    const covered = inside.reduce((sum, { b }) => sum + overlapArea(b, c), 0) / area;
    if (!isPicture) {
      if (covered > 0.3) return;                                      // text panel
      if (c.inkRatio > 0.8 && inside.length) return;                 // shaded box behind text
      if (area > pageArea * 0.6 && inside.length >= 3) return;        // page frame / background
      const rows = inside.filter(({ l }) => l.tabs.length);
      if (rows.length >= 2) {                                         // ruled table: stays text,
        if (mayCarve) {                                               // but graphics above/below it may be figures
          const ty0 = Math.min(...rows.map(r => r.b.y0)) - rows[0].l.size, ty1 = Math.max(...rows.map(r => r.b.y1)) + rows[0].l.size;
          const mask = new Uint8Array(cw * ch);
          for (let y = Math.floor(c.y0 / S); y < Math.ceil(c.y1 / S) && y < ch; y++) {
            if ((y + 1) * S > ty0 && y * S < ty1) continue;
            for (let x = Math.floor(c.x0 / S); x < Math.ceil(c.x1 / S) && x < cw; x++) mask[y * cw + x] = grown[y * cw + x];
          }
          components(mask).forEach(part => classify(part, false));
        }
        return;
      }
    }
    figures.push({ x0: Math.max(0, c.x0 - 1), y0: Math.max(0, c.y0 - 1), x1: Math.min(pg.width, c.x1 + 1), y1: Math.min(pg.height, c.y1 + 1) });
  };
  components(grown).forEach(c => classify(c, true));
  return { figures, bullets, rules, sample };
}

/* ── two-column pages ─────────────────────────────────────── */
function analyzeColumns(lines) {
  const one = { columns: 1 };
  const hz = lines.filter(l => Math.abs(l.angle) < 0.02 && l.text.trim().length > 2);
  if (hz.length < 10) return one;
  const L = percentile(hz.map(l => l.u0), 0.03), R = percentile(hz.map(l => l.u1), 0.97);
  const W = R - L, mid = (L + R) / 2;
  const left = [], right = [], span = [];
  for (const l of hz) (l.u1 <= mid + W * 0.03 ? left : l.u0 >= mid - W * 0.03 ? right : span).push(l);
  if (left.length < 5 || right.length < 5 || span.length > (left.length + right.length) * 0.4) return one;
  const leftEdge = percentile(left.map(l => l.u1), 0.9), rightEdge = percentile(right.map(l => l.u0), 0.1);
  if (rightEdge - leftEdge < 4 || leftEdge - L < W * 0.3 || R - rightEdge < W * 0.3) return one;
  return { columns: 2, L, R, split: (leftEdge + rightEdge) / 2, gap: rightEdge - leftEdge, rightLeft: rightEdge };
}

/* ── Word: lines → paragraphs ─────────────────────────────── */
function columnRights(lines) {
  for (const ln of lines) {
    const rights = [ln.u1];
    for (const o of lines) {
      if (o === ln || Math.abs(o.angle - ln.angle) > 0.02 || Math.abs(o.v - ln.v) > ln.size * 40) continue;
      const overlap = Math.min(ln.u1, o.u1) - Math.max(ln.u0, o.u0);
      const mutual = overlap > 0.5 * (ln.u1 - ln.u0) && overlap > 0.5 * (o.u1 - o.u0);
      const sameStart = Math.abs(o.u0 - ln.u0) < ln.size * 1.5 && Math.abs(o.size - ln.size) < ln.size * 0.12;
      if (mutual || sameStart) rights.push(o.u1);
    }
    ln.colRight = percentile(rights, 0.85);
  }
}

function continuesParagraph(p, ln, bounds) {
  const last = p.lines[p.lines.length - 1];
  if (Math.abs(ln.angle) > 0.02 || Math.abs(last.angle) > 0.02) return false;
  if (Math.abs(ln.size - last.size) > last.size * 0.12) return false;
  if (ln.tabs.length || last.tabs.length) return false;
  const lead = ln.v - last.v;
  if (lead < last.size * 0.6 || lead > last.size * 1.9) return false;
  if (p.lines.length >= 2) {
    const prevLead = last.v - p.lines[p.lines.length - 2].v;
    if (Math.abs(lead - prevLead) > last.size * 0.2) return false;
  }
  if (ln.marker) return false;

  const [bl, br] = bounds(last);
  // centred lines: continue only while the previous line is (nearly) full width
  const centered = Math.abs((ln.u0 + ln.u1) / 2 - (last.u0 + last.u1) / 2) < Math.max(2, last.size * 0.25) &&
    Math.abs(ln.u0 - last.u0) > last.size * 0.8;
  if (centered) return last.u1 - last.u0 > (br - bl) * 0.7;

  const bodyLeft = p.lines.length >= 2 ? p.lines[1].u0 : p.lines[0].marker ? p.lines[0].textStart : null;
  if (bodyLeft != null) {
    if (Math.abs(ln.u0 - bodyLeft) > last.size * 0.8) return false;
  } else if (ln.u0 > last.u0 + last.size * 0.8 || ln.u0 < last.u0 - last.size * 5) {
    return false;
  }
  // the previous line stopped early (the next word would have fit) → it ended a paragraph
  if (last.colRight - last.u1 > ln.firstWord + last.size * 0.6) return false;
  return true;
}

function toParagraphs(lines, bounds) {
  columnRights(lines);
  const paras = [];
  let p = null;
  for (const ln of lines) {
    if (p && continuesParagraph(p, ln, bounds)) p.lines.push(ln);
    else { p = { lines: [ln] }; paras.push(p); }
  }
  for (const para of paras) {
    const ls = para.lines;
    const boxes = ls.map(lineBox);
    para.size = ls[0].size;
    para.top = Math.min(...boxes.map(b => b.y0));
    para.bottom = Math.max(...boxes.map(b => b.y1));
    para.x0 = Math.min(...boxes.map(b => b.x0));
    para.x1 = Math.max(...boxes.map(b => b.x1));
    para.firstLeft = ls[0].u0;
    para.left = ls.length > 1 ? ls[1].u0 : ls[0].marker ? ls[0].textStart : ls[0].u0;
    para.lead = ls.length > 1 ? (ls[ls.length - 1].v - ls[0].v) / (ls.length - 1) : 0;
    para.rotated = Math.abs(ls[0].angle) > 0.02;
    para.chars = ls.reduce((n, l) => n + l.text.length, 0);
    para.tabs = ls.flatMap(l => l.tabs);
    para.runs = [];
    ls.forEach((l, i) => {
      l.runs.forEach((r, j) => {
        const run = { ...r };
        // "•  item" / "1. item" → marker, tab, text (the hanging indent lines the text up)
        if (j === 0 && i === 0 && l.marker && !run.text.includes('\t')) run.text = run.text.replace(/^(\s*\S+)\s*/, '$1\t');
        if (j === 0 && i > 0) {
          const prevRun = para.runs[para.runs.length - 1];
          if (prevRun && !/[-\s]$/.test(prevRun.text)) prevRun.text += ' ';
        }
        const lastRun = para.runs[para.runs.length - 1];
        if (lastRun && sameStyle(lastRun, run)) lastRun.text += run.text;
        else para.runs.push(run);
      });
    });
    para.runs.forEach((r, i) => {
      r.text = r.text.replace(/^\s+/, i === 0 ? '' : (m) => m).replace(/\t\s+/g, '\t').replace(/ {2,}/g, ' ');
      if (i > 0 && /\t$/.test(para.runs[i - 1].text)) r.text = r.text.replace(/^\s+/, '');
    });
    para.runs = para.runs.filter(r => r.text);
  }
  return paras;
}

function detectAlignment(para, colLeft, colRight) {
  const ls = para.lines;
  const width = colRight - colLeft;
  if (ls.length >= 2) {
    const lefts = ls.map(l => l.u0), rights = ls.map(l => l.u1);
    const bodyLefts = ls.length >= 3 ? lefts.slice(1) : lefts;
    const fullRights = rights.slice(0, -1);
    if (spread(ls.map(l => (l.u0 + l.u1) / 2)) < 3 && spread(lefts) > 4) return 'center';
    if (spread(rights) < 2 && spread(bodyLefts) > 4) return 'right';
    if (spread(bodyLefts) < 2.5 && spread(fullRights) < 2.5 && fullRights[0] > colLeft + width * 0.6 &&
        (ls.length >= 3 || rights[rights.length - 1] < fullRights[0] - 2)) return 'both';
    return 'left';
  }
  const l = ls[0], center = (l.u0 + l.u1) / 2;
  if (Math.abs(center - (colLeft + colRight) / 2) < width * 0.03 && l.u0 - colLeft > width * 0.08) return 'center';
  if (Math.abs(l.u1 - colRight) < width * 0.02 && l.u0 > colLeft + width * 0.45) return 'right';
  return 'left';
}

async function cropImage(render, box) {
  const s = render.viewport.scale;
  const sx = Math.floor(box.x0 * s), sy = Math.floor(box.y0 * s);
  const sw = Math.max(1, Math.ceil((box.x1 - box.x0) * s)), sh = Math.max(1, Math.ceil((box.y1 - box.y0) * s));
  const c = document.createElement('canvas');
  c.width = sw; c.height = sh;
  c.getContext('2d').drawImage(render.canvas, sx, sy, sw, sh, 0, 0, sw, sh);
  const small = sw * sh < 300 * 300;
  const data = await canvasToBytes(c, small ? 'image/png' : 'image/jpeg', 0.9);
  freeCanvas(c);
  return { type: small ? 'png' : 'jpg', data };
}

/* ============================================================
   PDF → WORD
   ============================================================ */
const WORD_LINES = { splitGap: 60, tabGap: 2.2 };

export async function pdfToDocx(bytes, { mode = 'editable', quality = 2, onProgress = () => {}, signal } = {}) {
  const docx = await loadLib('docx');
  const pdf = await openPdf(bytes);
  const N = pdf.numPages;
  const notes = [];
  try {
    if (mode === 'exact') return { blob: await exactDocx(docx, pdf, quality, onProgress, signal), notes };

    /* pass 1 — read and analyse every page */
    const pages = [];
    let figureCount = 0, anyText = false;
    for (let n = 1; n <= N; n++) {
      onProgress(`Reading page ${n} / ${N}…`);
      const page = await pdf.getPage(n);
      const pg = await readPage(page, { scale: 1, hideText: true, wantImages: true });
      anyText ||= pg.items.length > 0;
      const build = (items) => toLines(items, { ...WORD_LINES, links: pg.links });
      const { figures, bullets, rules, sample } = findGraphics(pg, build(pg.items));

      let items = pg.items.filter(it => {
        const [x, y] = itemCenter(it);
        return !figures.some(f => x >= f.x0 - 2 && x <= f.x1 + 2 && y >= f.y0 - 2 && y <= f.y1 + 2);
      });
      for (const { c, host } of bullets) {
        const at = items.indexOf(host.tokens[0].src);
        if (at !== -1) items.splice(at, 0, { ...host.tokens[0].src, str: '•', x0: c.x0, y0: host.v, width: c.x1 - c.x0 });
      }
      pg.figures = figures;
      pg.tables = detectTables(rules, items, pg);
      markDecorations(items, rules, pg.tables, figures);
      if (pg.tables.length) {
        const taken = new Set();
        for (const t of pg.tables) {
          for (const cell of t.cells) {
            cell.items.forEach(it => taken.add(it));
            cell.lines = build(cell.items);
            const [r, g, b] = sample((cell.box.x0 + cell.box.x1) / 2, cell.box.y0 + Math.min(4, (cell.box.y1 - cell.box.y0) / 3));
            cell.shade = r > 246 && g > 246 && b > 246 ? null : rgbToHex(r, g, b);
          }
        }
        items = items.filter(it => !taken.has(it));
      }
      const lines = build(items);
      pg.figures = [];
      if (figures.length) {
        const visible = await renderPage(page, quality, false);
        for (const f of figures) pg.figures.push({ ...f, image: await cropImage(visible, f) });
        freeCanvas(visible.canvas);
        figureCount += figures.length;
      }
      freeCanvas(pg.render.canvas);
      pg.render = null;
      pg.lines = lines;
      pg.layout = analyzeColumns(lines);
      pages.push(pg);
      page.cleanup();
      await yieldToUi(signal);
    }

    /* document-wide statistics: body size + font, margins per page size */
    const sizeChars = new Map(), familyChars = new Map();
    for (const pg of pages) for (const l of pg.lines) {
      const k = Math.round(l.size * 2) / 2;
      sizeChars.set(k, (sizeChars.get(k) || 0) + l.text.length);
    }
    const bodySize = [...sizeChars.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 11;
    const headingSizes = [...sizeChars.keys()].filter(s => s >= bodySize * 1.25).sort((a, b) => b - a);
    for (const pg of pages) for (const l of pg.lines) for (const r of l.runs) {
      if (Math.abs(r.size - bodySize) < 1) familyChars.set(r.family, (familyChars.get(r.family) || 0) + r.text.length);
    }
    const bodyFamily = [...familyChars.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'Calibri';

    const geometry = new Map();   // "w×h" → margins
    for (const pg of pages) {
      const key = `${Math.round(pg.width)}x${Math.round(pg.height)}`;
      if (!geometry.has(key)) geometry.set(key, { pages: [] });
      geometry.get(key).pages.push(pg);
    }
    for (const g of geometry.values()) {
      const pg0 = g.pages[0];
      const hz = g.pages.flatMap(pg => pg.lines.filter(l => Math.abs(l.angle) < 0.02));
      const tops = g.pages.map(pg => Math.min(...pg.lines.map(l => lineBox(l).y0), ...pg.figures.map(f => f.y0))).filter(Number.isFinite);
      g.left = clamp(hz.length ? percentile(hz.map(l => l.u0), 0.02) : 72, 18, pg0.width * 0.3);
      g.right = clamp(hz.length ? pg0.width - percentile(hz.map(l => l.u1), 0.98) - pg0.width * 0.02 : 72, 12, pg0.width * 0.3);
      g.top = clamp(tops.length ? Math.min(...tops) - 2 : 72, 12, 108);
      g.bottom = 30;
    }
    const geo = (pg) => geometry.get(`${Math.round(pg.width)}x${Math.round(pg.height)}`);

    /* pass 2 — pages → section chunks (1 or 2 columns) of blocks */
    const chunks = [];
    for (const [pi, pg] of pages.entries()) {
      onProgress(`Laying out page ${pi + 1} / ${N}…`);
      checkAbort(signal);
      const g = geo(pg);
      const lay = pg.layout;
      const colOf = (x0, x1) => {
        if (lay.columns !== 2) return 'span';
        if (x1 <= lay.split + 3) return 0;
        if (x0 >= lay.split - 3) return 1;
        return 'span';
      };
      const bounds = (ln) => {
        if (lay.columns === 2) {
          const c = colOf(ln.u0, ln.u1);
          if (c === 0) return [g.left, lay.split - lay.gap / 2];
          if (c === 1) return [lay.rightLeft, pg.width - g.right];
        }
        return [g.left, pg.width - g.right];
      };
      const paras = toParagraphs(pg.lines, bounds);
      let blocks = paras.map((p, i) => ({ kind: 'text', p, top: p.top, bottom: p.bottom, x0: p.x0, x1: p.x1, order: i }));
      for (const f of pg.figures) blocks.push({ kind: 'image', f, top: f.y0, bottom: f.y1, x0: f.x0, x1: f.x1, order: -1 });
      for (const t of pg.tables) blocks.push({ kind: 'table', t, top: t.box.y0, bottom: t.box.y1, x0: t.box.x0, x1: t.box.x1, order: -1 });
      blocks.forEach(b => { b.col = colOf(b.x0, b.x1); });
      blocks.sort((a, b) => a.top - b.top || a.order - b.order);

      if (lay.columns === 2 && blocks.some(b => b.col !== 'span')) {
        const colBlocks = blocks.filter(b => b.col !== 'span');
        const colTop = Math.min(...colBlocks.map(b => b.top)), colBottom = Math.max(...colBlocks.map(b => b.bottom));
        const head = blocks.filter(b => b.col === 'span' && b.bottom <= colTop + 4);
        const foot = blocks.filter(b => b.col === 'span' && b.top >= colBottom - 4 && !head.includes(b));
        const leftCol = blocks.filter(b => b.col === 0 || (b.col === 'span' && !head.includes(b) && !foot.includes(b)));
        const rightCol = blocks.filter(b => b.col === 1);
        let startsPage = true;
        if (head.length) { chunks.push({ pg, g, columns: 1, startsPage, parts: [{ blocks: head, from: g.top, left: g.left, right: pg.width - g.right }] }); startsPage = false; }
        chunks.push({
          pg, g, columns: 2, gap: lay.gap, startsPage,
          parts: [
            { blocks: leftCol, from: head.length ? Math.max(...head.map(b => b.bottom)) : g.top, left: g.left, right: lay.split - lay.gap / 2 },
            { blocks: rightCol, from: head.length ? Math.max(...head.map(b => b.bottom)) : g.top, left: lay.rightLeft, right: pg.width - g.right, columnBreak: true },
          ],
        });
        if (foot.length) chunks.push({ pg, g, columns: 1, startsPage: false, parts: [{ blocks: foot, from: colBottom, left: g.left, right: pg.width - g.right }] });
      } else {
        chunks.push({ pg, g, columns: 1, startsPage: true, parts: [{ blocks, from: g.top, left: g.left, right: pg.width - g.right }] });
      }
    }

    /* pass 3 — chunks → docx sections */
    const sections = [];
    let emptyPages = 0;
    for (const [ci, ch] of chunks.entries()) {
      const prev = sections[sections.length - 1];
      const mergeable = prev && prev.columns === 1 && ch.columns === 1 && prev.g === ch.g;
      const children = [];
      let pageBreakPending = ch.startsPage && mergeable;
      for (const part of ch.parts) {
        let prevBottom = part.from;
        let columnBreakPending = !!part.columnBreak;
        const contentW = part.right - part.left;
        if (!part.blocks.length && columnBreakPending) {
          children.push(new docx.Paragraph({ children: [new docx.ColumnBreak()] }));
          continue;
        }
        for (const blk of part.blocks) {
          const before = Math.max(0, blk.top - prevBottom);
          const lead = [];
          if (columnBreakPending) { lead.push(new docx.ColumnBreak()); columnBreakPending = false; }
          if (blk.kind === 'table') {
            // Word tables have no space-before, so an empty paragraph carries the gap
            if (lead.length || pageBreakPending || before > 2) {
              children.push(new docx.Paragraph({
                pageBreakBefore: pageBreakPending || undefined,
                spacing: { before: 0, after: 0, line: Math.max(1, Math.round(clamp(before, 0, 200) * TWIPS)), lineRule: docx.LineRuleType.EXACT },
                children: lead,
              }));
            }
            children.push(tableToDocx(docx, blk.t, { left: part.left, width: contentW }));
            children.push(new docx.Paragraph({ spacing: { before: 0, after: 0, line: 1, lineRule: docx.LineRuleType.EXACT }, children: [] }));
            pageBreakPending = false;
            prevBottom = blk.bottom;
            continue;
          }
          if (blk.kind === 'image') {
            const f = blk.f;
            let w = f.x1 - f.x0, h = f.y1 - f.y0;
            const pageContentH = ch.pg.height - ch.g.top - ch.g.bottom;
            const k = Math.min(1, (contentW + 4) / w, (pageContentH * 0.95) / h);
            w *= k; h *= k;
            const centered = Math.abs((f.x0 + f.x1) / 2 - (part.left + part.right) / 2) < contentW * 0.05 && f.x0 > part.left + 6;
            children.push(new docx.Paragraph({
              pageBreakBefore: pageBreakPending || undefined,
              alignment: centered ? docx.AlignmentType.CENTER : docx.AlignmentType.LEFT,
              indent: centered ? undefined : { left: Math.round(clamp(f.x0 - part.left, 0, Math.max(0, contentW - w)) * TWIPS) },
              spacing: { before: Math.round(Math.min(before, 200) * TWIPS), after: 0 },
              children: [...lead, new docx.ImageRun({
                type: f.image.type, data: f.image.data,
                transformation: { width: Math.round(w * PX_PER_PT), height: Math.round(h * PX_PER_PT) },
              })],
            }));
          } else {
            children.push(paragraphToDocx(docx, blk.p, {
              lead, pageBreakBefore: pageBreakPending, before, headingSizes,
              colLeft: part.left, colRight: part.right,
            }));
          }
          pageBreakPending = false;
          prevBottom = blk.bottom;
        }
      }
      if (!children.length) {
        if (ch.startsPage) emptyPages++;
        children.push(new docx.Paragraph({ pageBreakBefore: pageBreakPending || undefined, children: [] }));
      }

      if (mergeable) { prev.children.push(...children); continue; }
      const { pg, g } = ch;
      const landscape = pg.width > pg.height;
      const wT = Math.min(MAX_TWIPS, Math.round(pg.width * TWIPS)), hT = Math.min(MAX_TWIPS, Math.round(pg.height * TWIPS));
      sections.push({
        g, columns: ch.columns, children,
        properties: {
          type: ci === 0 ? undefined : ch.startsPage ? docx.SectionType.NEXT_PAGE : docx.SectionType.CONTINUOUS,
          page: {
            size: landscape
              ? { width: hT, height: wT, orientation: docx.PageOrientation.LANDSCAPE }
              : { width: wT, height: hT, orientation: docx.PageOrientation.PORTRAIT },
            margin: {
              top: Math.round(g.top * TWIPS), bottom: Math.round(g.bottom * TWIPS),
              left: Math.round(g.left * TWIPS), right: Math.round(g.right * TWIPS),
              header: Math.round(Math.min(g.top, 36) * TWIPS), footer: Math.round(Math.min(g.bottom, 24) * TWIPS),
            },
          },
          column: ch.columns === 2 ? { count: 2, space: Math.round(ch.gap * TWIPS), equalWidth: true } : undefined,
        },
      });
    }

    if (!anyText) notes.push('No selectable text found — pages were kept as pictures (scans need OCR, which isn’t available here).');
    if (figureCount) notes.push(`${figureCount} figure${figureCount > 1 ? 's' : ''} placed as pictures.`);
    if (chunks.some(c => c.columns === 2)) notes.push('Two-column pages use Word columns.');
    if (emptyPages) notes.push(`${emptyPages} blank page${emptyPages > 1 ? 's' : ''}.`);

    checkAbort(signal);
    onProgress('Writing .docx…');
    const file = new docx.Document({
      creator: 'PDF Studio',
      styles: {
        default: {
          document: {
            run: { font: bodyFamily, size: Math.round(bodySize * 2) },
            paragraph: { spacing: { after: 0, line: 240 } },
          },
        },
      },
      sections: sections.map(({ properties, children }) => ({ properties, children })),
    });
    return { blob: await docx.Packer.toBlob(file), notes };
  } finally {
    pdf.destroy();
  }
}

/* a detected grid → a real Word table: column widths and merges from the
   ruling lines, cell text re-flowed inside each cell's own bounds */
function tableToDocx(docx, tbl, { left, width }) {
  const PAD = 5.4;
  const scale = Math.min(1, width / Math.max(1, tbl.box.x1 - tbl.box.x0));
  const colWidth = (a, b) => Math.max(40, Math.round((tbl.xs[b] - tbl.xs[a]) * scale * TWIPS));
  const edge = (hex) => ({ style: docx.BorderStyle.SINGLE, size: 6, color: hex || '000000' });
  const none = { style: docx.BorderStyle.NONE, size: 0, color: 'auto' };
  const rows = [];
  for (let r = 0; r < tbl.ys.length - 1; r++) {
    const cells = tbl.cells.filter(c => c.r === r).sort((a, b) => a.c - b.c);
    if (!cells.length) continue;
    rows.push(new docx.TableRow({
      children: cells.map(cell => {
        const inner = { x0: cell.box.x0 + PAD, x1: cell.box.x1 - PAD };
        const paras = toParagraphs(cell.lines, () => [inner.x0, inner.x1]);
        const children = paras.length
          ? paras.map((p, i) => paragraphToDocx(docx, p, {
            lead: [], pageBreakBefore: false, before: i ? Math.max(0, p.top - paras[i - 1].bottom) : 0,
            headingSizes: [], colLeft: inner.x0, colRight: inner.x1,
          }))
          : [new docx.Paragraph({ spacing: { before: 0, after: 0 }, children: [] })];
        return new docx.TableCell({
          children,
          columnSpan: cell.colSpan > 1 ? cell.colSpan : undefined,
          rowSpan: cell.rowSpan > 1 ? cell.rowSpan : undefined,
          width: { size: colWidth(cell.c, cell.c + cell.colSpan), type: docx.WidthType.DXA },
          shading: cell.shade ? { type: docx.ShadingType.CLEAR, color: 'auto', fill: cell.shade } : undefined,
          borders: { top: edge(tbl.border), bottom: edge(tbl.border), left: edge(tbl.border), right: edge(tbl.border) },
        });
      }),
    }));
  }
  return new docx.Table({
    rows,
    layout: docx.TableLayoutType.FIXED,
    columnWidths: tbl.xs.slice(1).map((_, i) => colWidth(i, i + 1)),
    width: { size: Math.round((tbl.box.x1 - tbl.box.x0) * scale * TWIPS), type: docx.WidthType.DXA },
    indent: { size: Math.round(Math.max(0, tbl.box.x0 - left) * TWIPS), type: docx.WidthType.DXA },
    margins: { top: 0, bottom: 0, left: Math.round(PAD * TWIPS), right: Math.round(PAD * TWIPS) },
    borders: { insideHorizontal: none, insideVertical: none },
  });
}

function paragraphToDocx(docx, p, { lead, pageBreakBefore, before, headingSizes, colLeft, colRight }) {
  const fontKey = fontKeyFor(p.runs[0]?.family);
  const natural = fontLineFactor(fontKey) * p.size;
  const lineGap = p.lead || natural;
  const spacing = { after: 0, before: Math.round(clamp(before - Math.max(0, lineGap - p.size), 0, 400) * TWIPS) };
  if (p.lines.length > 1) {
    const mult = p.lead / natural;
    if (mult < 0.9 || mult > 1.1) {
      spacing.line = Math.round(240 * clamp(mult, 0.75, 3));
      spacing.lineRule = docx.LineRuleType.AUTO;
    }
  }
  const align = p.rotated || p.tabs.length ? 'left' : detectAlignment(p, colLeft, colRight);
  const indent = {};
  if (align === 'left' || align === 'both') {
    const left = Math.max(0, p.left - colLeft);
    if (left > 1) indent.left = Math.round(left * TWIPS);
    const first = p.firstLeft - p.left;
    if (first > 1) indent.firstLine = Math.round(first * TWIPS);
    else if (first < -1) indent.hanging = Math.round(Math.min(-first, left) * TWIPS);
  }
  const tabStops = [...new Set(p.tabs.map(t => Math.round((t - colLeft) * TWIPS)))]
    .filter(t => t > (indent.left || 0))
    .sort((a, b) => a - b)
    .map(position => ({ type: docx.TabStopType.LEFT, position }));

  let heading;
  const idx = headingSizes.findIndex(s => Math.abs(s - p.size) < 0.26);
  if (idx !== -1 && p.lines.length <= 3 && p.chars < 200 && !p.tabs.length) {
    heading = [docx.HeadingLevel.HEADING_1, docx.HeadingLevel.HEADING_2, docx.HeadingLevel.HEADING_3][Math.min(idx, 2)];
  }

  // consecutive runs sharing a link become one hyperlink
  const groups = [];
  for (const r of p.runs) {
    const g = groups[groups.length - 1];
    if (g && g.link === r.link) g.runs.push(r);
    else groups.push({ link: r.link, runs: [r] });
  }
  const children = [...lead];
  for (const g of groups) {
    const runs = g.runs.map(r => {
      const runChildren = [];
      r.text.split('\t').forEach((part, i) => { if (i) runChildren.push(new docx.Tab()); if (part) runChildren.push(part); });
      return new docx.TextRun({
        children: runChildren,
        font: r.family,
        size: Math.max(2, Math.round(r.size * 2)),
        bold: r.bold || undefined,
        italics: r.italic || undefined,
        underline: r.underline ? {} : undefined,
        strike: r.strike || undefined,
        color: r.color && r.color !== '000000' ? r.color : undefined,
        superScript: r.script === 'super' || undefined,
        subScript: r.script === 'sub' || undefined,
      });
    });
    if (g.link) children.push(new docx.ExternalHyperlink({ link: g.link, children: runs }));
    else children.push(...runs);
  }

  return new docx.Paragraph({
    heading,
    pageBreakBefore: pageBreakBefore || undefined,
    alignment: { center: docx.AlignmentType.CENTER, right: docx.AlignmentType.RIGHT, both: docx.AlignmentType.BOTH }[align] || docx.AlignmentType.LEFT,
    spacing,
    indent: Object.keys(indent).length ? indent : undefined,
    tabStops: tabStops.length ? tabStops : undefined,
    children,
  });
}

async function exactDocx(docx, pdf, quality, onProgress, signal) {
  const N = pdf.numPages;
  const sections = [];
  for (let n = 1; n <= N; n++) {
    onProgress(`Rendering page ${n} / ${N}…`);
    const page = await pdf.getPage(n);
    const { canvas, viewport } = await renderPage(page, quality, false);
    const data = await canvasToBytes(canvas, 'image/jpeg', 0.9);
    freeCanvas(canvas);
    const w = viewport.width / quality, h = viewport.height / quality;
    const wT = Math.min(MAX_TWIPS, Math.round(w * TWIPS)), hT = Math.min(MAX_TWIPS, Math.round(h * TWIPS));
    const landscape = w > h;
    sections.push({
      properties: {
        page: {
          size: landscape
            ? { width: hT, height: wT, orientation: docx.PageOrientation.LANDSCAPE }
            : { width: wT, height: hT, orientation: docx.PageOrientation.PORTRAIT },
          margin: { top: 0, bottom: 0, left: 0, right: 0, header: 0, footer: 0 },
        },
      },
      children: [new docx.Paragraph({
        children: [new docx.ImageRun({
          type: 'jpg', data,
          transformation: { width: Math.round((wT / TWIPS) * PX_PER_PT), height: Math.round((hT / TWIPS) * PX_PER_PT) },
          floating: {
            horizontalPosition: { relative: docx.HorizontalPositionRelativeFrom.PAGE, offset: 0 },
            verticalPosition: { relative: docx.VerticalPositionRelativeFrom.PAGE, offset: 0 },
            behindDocument: true, allowOverlap: true,
          },
        })],
      })],
    });
    page.cleanup();
    await yieldToUi(signal);
  }
  onProgress('Writing .docx…');
  return docx.Packer.toBlob(new docx.Document({ creator: 'PDF Studio', sections }));
}

/* ============================================================
   PDF → POWERPOINT
   ============================================================ */
export async function pdfToPptx(bytes, { mode = 'editable', quality = 2, onProgress = () => {}, signal } = {}) {
  const PptxGenJS = await loadLib('pptx');
  const pdf = await openPdf(bytes);
  const N = pdf.numPages;
  const notes = [];
  try {
    const pres = new PptxGenJS();
    const firstVp = (await pdf.getPage(1)).getViewport({ scale: 1 });
    const SW = firstVp.width, SH = firstVp.height;                 // slide size in points
    pres.defineLayout({ name: 'PDF', width: SW / 72, height: SH / 72 });
    pres.layout = 'PDF';

    let lockedPages = 0, boxCount = 0;
    for (let n = 1; n <= N; n++) {
      onProgress(`Building slide ${n} / ${N}…`);
      const page = await pdf.getPage(n);
      const data = await readPage(page, { scale: quality, hideText: mode === 'editable', wantImages: false });
      const slide = pres.addSlide();

      // fit the page into the slide (only differs when page sizes vary)
      const k = Math.min(SW / data.width, SH / data.height);
      const ox = (SW - data.width * k) / 2, oy = (SH - data.height * k) / 2;
      const jpg = bytesToDataUrl(await canvasToBytes(data.render.canvas, 'image/jpeg', 0.9), 'image/jpeg');
      freeCanvas(data.render.canvas);
      if (Math.abs(ox) < 0.5 && Math.abs(oy) < 0.5) slide.background = { data: jpg };
      else slide.addImage({ data: jpg, x: ox / 72, y: oy / 72, w: (data.width * k) / 72, h: (data.height * k) / 72 });

      if (mode === 'editable' && data.items.length) {
        const { glyphs, groupGlyphs } = data.render;
        if (!glyphs.length && !groupGlyphs) {
          lockedPages++;          // text drawn as outlines / Type3 / scan — it stays in the picture
        } else {
          const items = data.items.filter(it => it.painted || groupGlyphs > 0);
          const lines = toLines(items, { splitGap: 1.8, tabGap: Infinity, links: data.links });
          for (const block of toBlocks(lines)) {
            addTextBlock(slide, block, k, ox, oy);
            boxCount++;
          }
        }
      }
      page.cleanup();
      await yieldToUi(signal);
    }
    if (mode === 'editable') {
      notes.push(`${boxCount} editable text box${boxCount === 1 ? '' : 'es'} on ${N} slide${N === 1 ? '' : 's'}.`);
      if (lockedPages) notes.push(`${lockedPages} slide${lockedPages > 1 ? 's' : ''} use outlined or scanned text, kept as pictures.`);
    }
    checkAbort(signal);
    onProgress('Writing .pptx…');
    return { blob: await pres.write({ outputType: 'blob' }), notes };
  } finally {
    pdf.destroy();
  }
}

function toBlocks(lines) {
  const blocks = [];
  let b = null;
  for (const ln of lines) {
    if (b && joinsBlock(b, ln)) b.lines.push(ln);
    else { b = { lines: [ln] }; blocks.push(b); }
  }
  return blocks;
}
function joinsBlock(b, ln) {
  const last = b.lines[b.lines.length - 1], first = b.lines[0];
  if (Math.abs(ln.angle - last.angle) > 0.02) return false;
  if (Math.abs(ln.size - last.size) > last.size * 0.15) return false;
  const lead = ln.v - last.v;
  if (lead < last.size * 0.8 || lead > last.size * 1.7) return false;
  if (b.lines.length >= 2 && Math.abs(lead - (last.v - b.lines[b.lines.length - 2].v)) > last.size * 0.15) return false;
  if (ln.u0 > last.u1 || ln.u1 < last.u0) return false;
  const tol = last.size * 0.6;
  const leftOk = Math.abs(ln.u0 - first.u0) < tol;
  const centerOk = Math.abs((ln.u0 + ln.u1) / 2 - (first.u0 + first.u1) / 2) < tol;
  const rightOk = Math.abs(ln.u1 - first.u1) < tol;
  return leftOk || centerOk || rightOk;
}

function addTextBlock(slide, block, k, ox, oy) {
  const ls = block.lines;
  let align = 'left';
  if (ls.length > 1 && spread(ls.map(l => l.u0)) > 2) {
    if (spread(ls.map(l => (l.u0 + l.u1) / 2)) < 2) align = 'center';
    else if (spread(ls.map(l => l.u1)) < 2) align = 'right';
  }
  const lead = ls.length > 1 ? (ls[ls.length - 1].v - ls[0].v) / (ls.length - 1) : ls[0].size * 1.2;
  const u0 = Math.min(...ls.map(l => l.u0)), u1 = Math.max(...ls.map(l => l.u1));
  const pad = (u1 - u0) * 0.04 + 2;
  let left = u0;
  const width = u1 - u0 + pad;
  if (align === 'center') left -= pad / 2;
  else if (align === 'right') left -= pad;
  const top = ls[0].v - lead * 0.8;
  const height = lead * ls.length;

  // box centre back to page coordinates, then onto the slide
  const cos = Math.cos(ls[0].angle), sin = Math.sin(ls[0].angle);
  const cu = left + width / 2, cv = top + height / 2;
  const cx = cu * cos - cv * sin, cy = cu * sin + cv * cos;
  const w = width * k, h = height * k;
  const x = ox + cx * k - w / 2, y = oy + cy * k - h / 2;

  const runs = [];
  ls.forEach((l, i) => {
    l.runs.forEach((r, j) => {
      const options = {
        fontFace: r.family,
        fontSize: Math.max(1, Math.round(r.size * k * 2) / 2),
        bold: r.bold, italic: r.italic,
        color: r.color || '000000',
      };
      if (r.underline) options.underline = { style: 'sng' };
      if (r.strike) options.strike = 'sngStrike';
      if (r.script === 'super') options.superscript = true;
      if (r.script === 'sub') options.subscript = true;
      if (r.link) options.hyperlink = { url: r.link };
      if (j === l.runs.length - 1 && i < ls.length - 1) options.breakLine = true;
      runs.push({ text: r.text, options });
    });
  });

  const angleDeg = (ls[0].angle * 180) / Math.PI;
  slide.addText(runs, {
    x: x / 72, y: y / 72, w: w / 72, h: h / 72,
    margin: 0, wrap: false, fit: 'none', valign: 'top', align,
    lineSpacing: ls.length > 1 ? Math.round(lead * k * 10) / 10 : undefined,
    paraSpaceBefore: 0, paraSpaceAfter: 0,
    rotate: Math.abs(angleDeg) > 0.5 ? Math.round(((angleDeg % 360) + 360) % 360) : undefined,
  });
}
