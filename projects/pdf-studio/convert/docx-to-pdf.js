/* ============================================================
   PDF Studio — convert/docx-to-pdf.js
   Word (.docx) → PDF, entirely in the browser.

   The document XML is read directly — styles, numbering, tables,
   pictures, text boxes, headers/footers, fields and footnotes —
   and laid out by pdfmake with metric-compatible fonts, so the
   text stays real and selectable and wraps close to how Word
   wrapped it. Tab stops are positioned with the fonts' own
   advance widths.
   ============================================================ */

import {
  loadLib, openZip, readXml, readRels, relOfType, kids, kid, kidPath, desc, attr, relAttr, num, onOff,
  parseTheme, firstColor, fontKeyFor, fontDisplayName, fontLineFactor, fetchFont, measureText,
  twipToPt, emuToPt, hexToRgb, rgbToHex, bytesToBase64, bytesToDataUrl, decodeImage,
  isPua, mapSymbol, normalizeText, yieldToUi, checkAbort,
} from './shared.js';
import { shapeGeometry, toSvgPath, pathEnds, arrowHead } from './geometry.js';

const PAGE_TOKEN = '{{PAGE}}';
const PAGES_TOKEN = '{{NUMPAGES}}';

const HIGHLIGHT = {
  yellow: 'FFFF00', green: '00FF00', cyan: '00FFFF', magenta: 'FF00FF', blue: '0000FF', red: 'FF0000',
  darkBlue: '000080', darkCyan: '008080', darkGreen: '008000', darkMagenta: '800080', darkRed: '800000',
  darkYellow: '808000', darkGray: '808080', lightGray: 'C0C0C0', black: '000000', white: 'FFFFFF',
};

/* ── package ───────────────────────────────────────────────── */
async function loadPackage(zip) {
  const rootRels = await readRels(zip, '');
  const mainPath = Object.values(rootRels).find(r => r.type === 'officeDocument')?.target || 'word/document.xml';
  const doc = await readXml(zip, mainPath);
  const body = doc && desc(doc, 'body')[0];
  if (!body) throw new Error("That doesn't look like a Word document");
  const rels = await readRels(zip, mainPath);
  const partPath = (type) => relOfType(rels, type)?.target;
  const [stylesDoc, numberingDoc, themeDoc, settingsDoc, footnotesDoc, endnotesDoc, coreDoc] = await Promise.all([
    readXml(zip, partPath('styles')), readXml(zip, partPath('numbering')), readXml(zip, partPath('theme')),
    readXml(zip, partPath('settings')), readXml(zip, partPath('footnotes')), readXml(zip, partPath('endnotes')),
    readXml(zip, relOfType(rootRels, 'core-properties')?.target),
  ]);
  const ctx = {
    zip, body, rels,
    theme: parseTheme(themeDoc),
    styles: parseStyles(stylesDoc),
    numbering: parseNumbering(numberingDoc),
    counters: {}, seenNums: new Set(),
    defaultTabStop: twipToPt(attr(desc(settingsDoc, 'defaultTabStop')[0], 'val') ?? 720) || 36,
    evenOdd: onOff(desc(settingsDoc, 'evenAndOddHeaders')[0]) || false,
    notes: new Set(), fontsUsed: new Set(), fontNames: new Set(),
    images: {}, imageCache: new Map(),
    noteParts: { footnote: footnotesDoc, endnote: endnotesDoc },
    notePaths: { footnote: partPath('footnotes'), endnote: partPath('endnotes') },
    noteOrder: [], noteIds: new Map(),
    info: {
      title: desc(coreDoc, 'title')[0]?.textContent || undefined,
      author: desc(coreDoc, 'creator')[0]?.textContent || undefined,
      creator: 'PDF Studio',
    },
  };
  const defR = readRPr(ctx.styles.defRPr, ctx, {});
  ctx.defaultFont = defR.font || ctx.theme.minorFont || 'Calibri';
  ctx.defaultSize = defR.size || 10;
  return ctx;
}

/* ── styles ────────────────────────────────────────────────── */
function parseStyles(doc) {
  const st = { byId: {}, defPPr: null, defRPr: null, defaultPara: null, defaultTable: null };
  if (!doc) return st;
  const root = doc.documentElement;
  const dd = kid(root, 'docDefaults');
  st.defRPr = kidPath(dd, 'rPrDefault', 'rPr');
  st.defPPr = kidPath(dd, 'pPrDefault', 'pPr');
  for (const s of kids(root, 'style')) {
    const id = attr(s, 'styleId'), type = attr(s, 'type');
    const cond = {};
    for (const c of kids(s, 'tblStylePr')) cond[attr(c, 'type')] = c;
    st.byId[id] = {
      id, type, basedOn: attr(kid(s, 'basedOn'), 'val'),
      pPr: kid(s, 'pPr'), rPr: kid(s, 'rPr'), tblPr: kid(s, 'tblPr'), tcPr: kid(s, 'tcPr'), cond,
    };
    if (/^(1|true|on)$/.test(attr(s, 'default') || '')) {
      if (type === 'paragraph') st.defaultPara = id;
      if (type === 'table') st.defaultTable = id;
    }
  }
  return st;
}
function styleChain(st, id) {
  const chain = [], seen = new Set();
  while (id && st.byId[id] && !seen.has(id)) {
    seen.add(id);
    chain.unshift(st.byId[id]);
    id = st.byId[id].basedOn;
  }
  return chain;
}

const THEME_SLOT = {
  text1: 'dk1', dark1: 'dk1', background1: 'lt1', light1: 'lt1', text2: 'dk2', dark2: 'dk2',
  background2: 'lt2', light2: 'lt2', hyperlink: 'hlink', followedHyperlink: 'folHlink',
  tx1: 'dk1', bg1: 'lt1', tx2: 'dk2', bg2: 'lt2',
};
function themeHex(ctx, name, tint, shade) {
  const hex = ctx.theme.colors[THEME_SLOT[name] || name];
  if (!hex) return null;
  let [r, g, b] = hexToRgb(hex);
  if (tint) { const t = parseInt(tint, 16) / 255; [r, g, b] = [r, g, b].map(c => c * t + 255 * (1 - t)); }
  if (shade) { const s = parseInt(shade, 16) / 255; [r, g, b] = [r, g, b].map(c => c * s); }
  return rgbToHex(r, g, b);
}
const schemeFor = (ctx) => (name) => themeHex(ctx, name);

function shadeFill(el, ctx) {
  if (!el) return null;
  if (attr(el, 'val') === 'solid') {
    const c = attr(el, 'color');
    if (c && c !== 'auto') return c.toUpperCase();
  }
  const fill = attr(el, 'fill');
  if (fill && fill !== 'auto') return fill.toUpperCase();
  const theme = attr(el, 'themeFill');
  return theme ? themeHex(ctx, theme, attr(el, 'themeFillTint'), attr(el, 'themeFillShade')) : null;
}

function readBorder(b, ctx) {
  const val = attr(b, 'val');
  if (!val || val === 'nil' || val === 'none') return { none: true };
  const color = attr(b, 'color');
  return {
    width: Math.max(0.25, num(attr(b, 'sz'), 4) / 8),
    color: color && color !== 'auto' ? color.toUpperCase() : (attr(b, 'themeColor') ? themeHex(ctx, attr(b, 'themeColor')) : '000000'),
    space: num(attr(b, 'space')),
  };
}
const normSide = (s) => (s === 'start' ? 'left' : s === 'end' ? 'right' : s);

function readRPr(el, ctx, r) {
  if (!el) return r;
  for (const c of el.children) {
    switch (c.localName) {
      case 'rFonts': {
        const theme = attr(c, 'asciiTheme') || attr(c, 'hAnsiTheme');
        const f = theme ? (/major/i.test(theme) ? ctx.theme.majorFont : ctx.theme.minorFont) : (attr(c, 'ascii') || attr(c, 'hAnsi'));
        if (f) r.font = f;
        break;
      }
      case 'b': r.bold = onOff(c); break;
      case 'i': r.italic = onOff(c); break;
      case 'u': { const v = attr(c, 'val'); r.underline = v && v !== 'none' ? v : false; break; }
      case 'strike': case 'dstrike': r.strike = onOff(c); break;
      case 'color': {
        const v = attr(c, 'val');
        if (v && v !== 'auto') r.color = v.toUpperCase();
        else if (attr(c, 'themeColor')) r.color = themeHex(ctx, attr(c, 'themeColor'), attr(c, 'themeTint'), attr(c, 'themeShade'));
        else r.color = null;
        break;
      }
      case 'sz': r.size = num(attr(c, 'val'), 22) / 2; break;
      case 'highlight': { const v = attr(c, 'val'); r.highlight = v && v !== 'none' ? HIGHLIGHT[v] || null : null; break; }
      case 'shd': r.shade = shadeFill(c, ctx); break;
      case 'vertAlign': { const v = attr(c, 'val'); r.script = v === 'superscript' ? 'super' : v === 'subscript' ? 'sub' : null; break; }
      case 'caps': r.caps = onOff(c); break;
      case 'smallCaps': r.smallCaps = onOff(c); break;
      case 'vanish': r.hidden = onOff(c); break;
      case 'spacing': r.charSpacing = num(attr(c, 'val')) / 20; break;
    }
  }
  return r;
}

function readPPr(el, ctx, p) {
  if (!el) return p;
  for (const c of el.children) {
    switch (c.localName) {
      case 'jc': {
        const v = attr(c, 'val');
        p.align = v === 'center' ? 'center' : /^(right|end)$/.test(v) ? 'right'
          : /^(both|distribute|.*Kashida|thaiDistribute)$/.test(v) ? 'justify' : 'left';
        break;
      }
      case 'spacing': {
        const sp = p.spacing = { ...p.spacing };
        for (const k of ['before', 'after', 'line']) if (attr(c, k) != null) sp[k] = num(attr(c, k));
        if (attr(c, 'lineRule')) sp.lineRule = attr(c, 'lineRule');
        else if (attr(c, 'line') != null) sp.lineRule = 'auto';
        if (attr(c, 'beforeAutospacing') != null) sp.beforeAuto = /^(1|true|on)$/.test(attr(c, 'beforeAutospacing'));
        if (attr(c, 'afterAutospacing') != null) sp.afterAuto = /^(1|true|on)$/.test(attr(c, 'afterAutospacing'));
        break;
      }
      case 'ind': {
        const ind = p.ind = { ...p.ind };
        const left = attr(c, 'left') ?? attr(c, 'start');
        const right = attr(c, 'right') ?? attr(c, 'end');
        if (left != null) ind.left = num(left);
        if (right != null) ind.right = num(right);
        if (attr(c, 'firstLine') != null) { ind.firstLine = num(attr(c, 'firstLine')); ind.hanging = 0; }
        if (num(attr(c, 'hanging')) > 0) { ind.hanging = num(attr(c, 'hanging')); ind.firstLine = 0; }
        break;
      }
      case 'numPr': {
        const n = { ...p.numPr };
        const id = attr(kid(c, 'numId'), 'val'), il = attr(kid(c, 'ilvl'), 'val');
        if (id != null) n.numId = id;
        if (il != null) n.ilvl = num(il);
        p.numPr = n;
        break;
      }
      case 'pageBreakBefore': p.pageBreakBefore = onOff(c); break;
      case 'keepNext': p.keepNext = onOff(c); break;
      case 'contextualSpacing': p.contextual = onOff(c); break;
      case 'shd': p.shade = shadeFill(c, ctx); break;
      case 'pBdr': {
        p.borders = { ...p.borders };
        for (const b of c.children) p.borders[normSide(b.localName)] = readBorder(b, ctx);
        break;
      }
      case 'tabs': {
        const tabs = [...(p.tabs || [])];
        for (const t of kids(c, 'tab')) {
          const pos = num(attr(t, 'pos')), val = attr(t, 'val');
          const at = tabs.findIndex(x => Math.abs(x.pos - pos) < 5);
          if (at !== -1) tabs.splice(at, 1);
          if (val !== 'clear') tabs.push({ pos, val, leader: attr(t, 'leader') });
        }
        p.tabs = tabs;
        break;
      }
    }
  }
  return p;
}

/* effective paragraph + run-base properties, in Word's precedence order */
function paraProps(pEl, ctx, env) {
  const pPr = kid(pEl, 'pPr');
  const explicitStyle = attr(kid(pPr, 'pStyle'), 'val');
  const styleId = explicitStyle || ctx.styles.defaultPara;
  const p = {}, r = {};
  readPPr(ctx.styles.defPPr, ctx, p);
  readRPr(ctx.styles.defRPr, ctx, r);
  const table = env.tableLayer;
  const applyTable = () => {
    if (!table) return;
    table.pPr.forEach(e => readPPr(e, ctx, p));
    table.rPr.forEach(e => readRPr(e, ctx, r));
  };
  // Word lets table-style formatting beat the default paragraph style, but not other styles
  const normal = !explicitStyle || styleId === ctx.styles.defaultPara;
  if (!normal) applyTable();
  for (const s of styleChain(ctx.styles, styleId)) { readPPr(s.pPr, ctx, p); readRPr(s.rPr, ctx, r); }
  if (normal) applyTable();
  const direct = readPPr(pPr, ctx, {});
  const numPr = { ...p.numPr, ...direct.numPr };
  if (numPr.numId && numPr.numId !== '0') {
    const lvl = numberingLevel(ctx, numPr.numId, numPr.ilvl || 0);
    if (lvl) {
      readPPr(lvl.pPr, ctx, p);
      p.list = { numId: numPr.numId, ilvl: numPr.ilvl || 0, lvl };
    }
  }
  readPPr(pPr, ctx, p);
  if (numPr.numId === '0') p.list = null;
  return { p, r, styleId };
}

function runProps(rEl, base, ctx) {
  const rPr = kid(rEl, 'rPr');
  const r = { ...base };
  const rStyle = attr(kid(rPr, 'rStyle'), 'val');
  if (rStyle) for (const s of styleChain(ctx.styles, rStyle)) readRPr(s.rPr, ctx, r);
  return readRPr(rPr, ctx, r);
}

/* ── numbering ─────────────────────────────────────────────── */
function parseLevel(l) {
  return {
    start: num(attr(kid(l, 'start'), 'val'), 1),
    fmt: attr(kid(l, 'numFmt'), 'val') || 'decimal',
    text: attr(kid(l, 'lvlText'), 'val') ?? '',
    suff: attr(kid(l, 'suff'), 'val') || 'tab',
    legal: !!kid(l, 'isLgl'),
    pPr: kid(l, 'pPr'), rPr: kid(l, 'rPr'),
  };
}
function parseNumbering(doc) {
  const n = { abstract: {}, nums: {} };
  if (!doc) return n;
  const root = doc.documentElement;
  for (const a of kids(root, 'abstractNum')) {
    const levels = {};
    for (const l of kids(a, 'lvl')) levels[num(attr(l, 'ilvl'))] = parseLevel(l);
    n.abstract[attr(a, 'abstractNumId')] = { levels, numStyleLink: attr(kid(a, 'numStyleLink'), 'val') };
  }
  for (const x of kids(root, 'num')) {
    const overrides = {};
    for (const o of kids(x, 'lvlOverride')) {
      const so = kid(o, 'startOverride');
      overrides[num(attr(o, 'ilvl'))] = { start: so ? num(attr(so, 'val')) : null, lvl: kid(o, 'lvl') ? parseLevel(kid(o, 'lvl')) : null };
    }
    n.nums[attr(x, 'numId')] = { abstractId: attr(kid(x, 'abstractNumId'), 'val'), overrides };
  }
  return n;
}
function listInfo(ctx, numId) {
  const nm = ctx.numbering.nums[numId];
  if (!nm) return null;
  let key = nm.abstractId, abs = ctx.numbering.abstract[key];
  for (let hop = 0; abs && !Object.keys(abs.levels).length && abs.numStyleLink && hop < 3; hop++) {
    const linked = attr(kidPath(ctx.styles.byId[abs.numStyleLink]?.pPr, 'numPr', 'numId'), 'val');
    const ln = linked && ctx.numbering.nums[linked];
    if (!ln) break;
    key = ln.abstractId;
    abs = ctx.numbering.abstract[key];
  }
  return abs ? { key, levels: abs.levels, overrides: nm.overrides } : null;
}
function numberingLevel(ctx, numId, ilvl) {
  const info = listInfo(ctx, numId);
  return info ? info.overrides[ilvl]?.lvl || info.levels[ilvl] || null : null;
}

const toRoman = (n) => {
  const map = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
  let out = '';
  for (const [v, s] of map) while (n >= v) { out += s; n -= v; }
  return out;
};
function formatNumber(n, fmt) {
  switch (fmt) {
    case 'decimalZero': return n < 10 ? '0' + n : String(n);
    case 'upperRoman': return toRoman(n);
    case 'lowerRoman': return toRoman(n).toLowerCase();
    case 'upperLetter': return String.fromCharCode(65 + ((n - 1) % 26)).repeat(Math.floor((n - 1) / 26) + 1);
    case 'lowerLetter': return String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.floor((n - 1) / 26) + 1);
    case 'ordinal': return n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
    default: return String(n);
  }
}

function listMarker(ctx, p, r) {
  const info = listInfo(ctx, p.list.numId);
  if (!info) return null;
  const counters = ctx.counters[info.key] ||= [];
  if (!ctx.seenNums.has(p.list.numId)) {
    ctx.seenNums.add(p.list.numId);
    for (const [il, o] of Object.entries(info.overrides)) if (o.start != null) counters[il] = o.start - 1;
  }
  const lvlOf = (k) => info.overrides[k]?.lvl || info.levels[k];
  const il = p.list.ilvl;
  counters[il] = counters[il] == null ? (lvlOf(il)?.start ?? 1) : counters[il] + 1;
  for (let k = il + 1; k < 9; k++) counters[k] = null;
  const lvl = p.list.lvl;
  let label;
  if (lvl.fmt === 'bullet') label = lvl.text;
  else if (lvl.fmt === 'none') label = lvl.text.replace(/%\d/g, '');
  else {
    label = lvl.text.replace(/%(\d)/g, (_, d) => {
      const k = +d - 1;
      const v = counters[k] ?? lvlOf(k)?.start ?? 1;
      return formatNumber(v, lvl.legal && k !== il ? 'decimal' : lvlOf(k)?.fmt || 'decimal');
    });
  }
  if (!label) return null;
  const rp = readRPr(lvl.rPr, ctx, { ...r });
  if (/symbol|wingding|webding/i.test(rp.font || '') || [...label].some(ch => isPua(ch.codePointAt(0)))) {
    label = mapSymbol(label, rp.font);
    rp.font = 'Arial';
  }
  return { text: label, suff: lvl.suff, rp: { ...rp, underline: false, strike: false, highlight: null, shade: null, script: null } };
}

/* ── text objects for pdfmake ──────────────────────────────── */
function fontSpec(text, rp, ctx) {
  let font = rp.font || ctx.defaultFont;
  let t = normalizeText(text);
  if (/symbol|wingding|webding/i.test(font) || [...t].some(ch => isPua(ch.codePointAt(0)))) {
    t = mapSymbol(t, font);
    font = 'Arial';
  }
  ctx.fontNames.add(font);
  let key = fontKeyFor(font);
  for (const ch of t) {
    const c = ch.codePointAt(0);
    if (c < 0x370) continue;
    if (c >= 0x590 && c <= 0x5ff && (key === 'carlito' || key === 'caladea')) key = 'arimo';
    else if (c <= 0x4ff && key === 'caladea') key = 'tinos';
    else if ((c >= 0x600 && c <= 0x6ff) || (c >= 0x2e80 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af)) {
      ctx.notes.add('Some characters (e.g. Arabic, Chinese, Japanese or Korean) aren’t in the bundled fonts and may be missing.');
    }
  }
  let size = rp.size || ctx.defaultSize;
  if (rp.caps) t = t.toUpperCase();
  if (rp.smallCaps) { t = t.toUpperCase(); size *= 0.82; }
  if (rp.script) size *= 0.58;
  return { text: t, key, bold: !!rp.bold, italic: !!rp.italic, size };
}

function textObj(text, rp, ctx, link) {
  const f = fontSpec(text, rp, ctx);
  ctx.fontsUsed.add(`${f.key}|${+f.bold}|${+f.italic}`);
  const o = { text: f.text, font: fontDisplayName(f.key), fontSize: f.size, bold: f.bold, italics: f.italic };
  if (rp.color && rp.color !== '000000') o.color = '#' + rp.color;
  if (rp.underline) {
    o.decoration = 'underline';
    if (rp.underline === 'double') o.decorationStyle = 'double';
    else if (/dot/i.test(rp.underline)) o.decorationStyle = 'dotted';
    else if (/dash/i.test(rp.underline)) o.decorationStyle = 'dashed';
    else if (/wav/i.test(rp.underline)) o.decorationStyle = 'wavy';
  } else if (rp.strike) o.decoration = 'lineThrough';
  const bg = rp.highlight || rp.shade;
  if (bg && bg !== 'FFFFFF') o.background = '#' + bg;
  if (rp.script === 'super') o.sup = true;
  else if (rp.script === 'sub') o.sub = true;
  if (rp.charSpacing) o.characterSpacing = rp.charSpacing;
  if (link) o.link = link;
  return o;
}

async function measureItems(items, ctx) {
  let w = 0;
  for (const it of items) {
    if (it.type !== 'text' || !it.text) continue;
    const f = fontSpec(it.text, it.rp, ctx);
    w += await measureText(f.text, f.key, f.bold, f.italic, f.size) + (it.rp.charSpacing || 0) * f.text.length;
  }
  return w;
}

/* ── pictures ──────────────────────────────────────────────── */
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', jpe: 'image/jpeg', gif: 'image/gif',
  bmp: 'image/bmp', webp: 'image/webp', tif: 'image/tiff', tiff: 'image/tiff', svg: 'image/svg+xml',
};
function imageData(rid, rels, ctx, crop) {
  const rel = rid && rels[rid];
  if (!rel || rel.external) return null;
  const file = ctx.zip.file(rel.target);
  if (!file) return null;
  const cacheKey = rel.target + '|' + JSON.stringify(crop || null);
  if (!ctx.imageCache.has(cacheKey)) {
    ctx.imageCache.set(cacheKey, (async () => {
      const ext = rel.target.split('.').pop().toLowerCase();
      const bytes = await file.async('uint8array');
      if (/^(emf|wmf|emz|wmz)$/.test(ext)) {
        ctx.notes.add('Windows metafile pictures (EMF/WMF) can’t be drawn in a browser and were left out.');
        return null;
      }
      if (ext === 'svg') return { svg: new TextDecoder().decode(bytes) };
      const mime = MIME[ext] || 'application/octet-stream';
      const hasCrop = crop && (crop.l || crop.t || crop.r || crop.b);
      // PDF engines choke on 16-bit or interlaced PNGs — those get re-encoded
      const awkwardPng = mime === 'image/png' && (bytes[24] === 16 || bytes[28] === 1);
      let url;
      if ((mime === 'image/jpeg' || mime === 'image/png') && !hasCrop && !awkwardPng) {
        url = bytesToDataUrl(bytes, mime);
      } else {
        try {
          const canvas = await decodeImage(bytes, mime, crop);
          url = canvas.toDataURL(mime === 'image/jpeg' ? 'image/jpeg' : 'image/png', 0.92);
          canvas.width = canvas.height = 0;
        } catch {
          ctx.notes.add(`Some ${ext.toUpperCase()} pictures couldn’t be decoded and were left out.`);
          return null;
        }
      }
      const name = 'img' + Object.keys(ctx.images).length;
      ctx.images[name] = url;
      return { image: name };
    })());
  }
  return ctx.imageCache.get(cacheKey);
}

function pictureData(pic, rels, ctx) {
  const blip = desc(pic, 'blip')[0];
  if (!blip) return null;
  const sr = desc(pic, 'srcRect')[0];
  const f = (k) => Math.max(0, num(attr(sr, k)) / 100000);
  const crop = sr ? { l: f('l'), t: f('t'), r: f('r'), b: f('b') } : null;
  return imageData(relAttr(blip, 'embed') || relAttr(blip, 'link'), rels, ctx, crop);
}

function readAnchor(a) {
  const ph = kid(a, 'positionH'), pv = kid(a, 'positionV');
  const off = (el) => { const o = kid(el, 'posOffset'); return o ? emuToPt(o.textContent) : null; };
  return {
    behind: /^(1|true)$/.test(attr(a, 'behindDoc') || ''),
    wrapNone: !!kid(a, 'wrapNone'),
    hRel: attr(ph, 'relativeFrom'), hOff: off(ph), hAlign: kid(ph, 'align')?.textContent,
    vRel: attr(pv, 'relativeFrom'), vOff: off(pv), vAlign: kid(pv, 'align')?.textContent,
  };
}

async function collectDrawing(d, ctx, env, st) {
  const box = kid(d, 'inline') || kid(d, 'anchor');
  if (!box) return;
  const ext = kid(box, 'extent');
  const w = emuToPt(attr(ext, 'cx')), h = emuToPt(attr(ext, 'cy'));
  const gd = kidPath(box, 'graphic', 'graphicData');
  const uri = attr(gd, 'uri') || '';
  const anchor = box.localName === 'anchor' ? readAnchor(box) : null;
  if (kid(gd, 'pic')) {
    const data = await pictureData(kid(gd, 'pic'), env.rels, ctx);
    if (data) st.items.push({ type: 'image', data, w, h, anchor });
    return;
  }
  if (/chart/i.test(uri)) { ctx.notes.add('Charts can’t be drawn here and were left out.'); return; }
  if (/diagram/i.test(uri)) { ctx.notes.add('SmartArt graphics were left out.'); return; }
  const parts = [];
  await collectShapes(gd, ctx, env, parts, { top: true, w, h, map: (x, y, pw, ph) => [x, y, pw, ph] });
  if (parts.length) st.items.push({ type: 'drawing', parts, w, h, anchor });
}

const readXf = (xfrm) => {
  const off = kid(xfrm, 'off'), ext = kid(xfrm, 'ext');
  return {
    x: emuToPt(attr(off, 'x')), y: emuToPt(attr(off, 'y')), w: emuToPt(attr(ext, 'cx')), h: emuToPt(attr(ext, 'cy')),
    rot: num(attr(xfrm, 'rot')) / 60000, flipH: /^(1|true)$/.test(attr(xfrm, 'flipH') || ''), flipV: /^(1|true)$/.test(attr(xfrm, 'flipV') || ''),
  };
};

/* shapes, pictures and groups inside a drawing → parts positioned in the drawing's box */
async function collectShapes(container, ctx, env, parts, frame) {
  const scheme = schemeFor(ctx);
  for (const el of kids(container)) {
    const name = el.localName;
    if (name !== 'wsp' && name !== 'pic' && name !== 'wgp' && name !== 'grpSp') continue;
    const group = name === 'wgp' || name === 'grpSp';
    const spPr = kid(el, group ? 'grpSpPr' : 'spPr');
    const xf = kid(spPr, 'xfrm');
    let b = xf ? readXf(xf) : { x: 0, y: 0, w: frame.w, h: frame.h, rot: 0, flipH: false, flipV: false };
    if (frame.top) b = { ...b, x: 0, y: 0, w: frame.w, h: frame.h };
    const [x, y, w, h] = frame.map(b.x, b.y, b.w, b.h);
    if (group) {
      const chOff = kid(xf, 'chOff'), chExt = kid(xf, 'chExt');
      const cx = emuToPt(attr(chOff, 'x')), cy = emuToPt(attr(chOff, 'y'));
      const sx = num(attr(chExt, 'cx')) ? w / emuToPt(attr(chExt, 'cx')) : 1;
      const sy = num(attr(chExt, 'cy')) ? h / emuToPt(attr(chExt, 'cy')) : 1;
      await collectShapes(el, ctx, env, parts, { w, h, map: (px, py, pw, ph) => [x + (px - cx) * sx, y + (py - cy) * sy, pw * sx, ph * sy] });
      continue;
    }
    if (name === 'pic') {
      const data = await pictureData(el, env.rels, ctx);
      if (data) parts.push({ kind: 'image', data, x, y, w, h });
      continue;
    }
    const style = kid(el, 'style');
    let fill = null, line = null;
    if (kid(spPr, 'solidFill')) fill = firstColor(kid(spPr, 'solidFill'), scheme)?.hex;
    else if (kid(spPr, 'gradFill')) fill = firstColor(desc(kid(spPr, 'gradFill'), 'gs')[0], scheme)?.hex;
    else if (!kid(spPr, 'noFill') && !kid(spPr, 'blipFill') && num(attr(kid(style, 'fillRef'), 'idx')) > 0) fill = firstColor(kid(style, 'fillRef'), scheme)?.hex;
    const ln = kid(spPr, 'ln');
    const styleLine = num(attr(kid(style, 'lnRef'), 'idx')) > 0 ? firstColor(kid(style, 'lnRef'), scheme)?.hex || null : null;
    if (ln) line = kid(ln, 'noFill') ? null : firstColor(kid(ln, 'solidFill'), scheme)?.hex || styleLine;
    else line = styleLine;
    const end = (tag) => {
      const e = kid(ln, tag), type = attr(e, 'type');
      return type && type !== 'none' ? { type, w: attr(e, 'w') || 'med', len: attr(e, 'len') || 'med' } : null;
    };
    const part = {
      kind: 'shape', x, y, w, h, rot: b.rot, flipH: b.flipH, flipV: b.flipV, spPr, fill, line,
      lineWidth: attr(ln, 'w') != null ? emuToPt(attr(ln, 'w')) : 0.75, head: end('headEnd'), tail: end('tailEnd'),
    };
    const txbx = desc(el, 'txbxContent')[0];
    if (txbx) {
      part.kind = 'box';
      const bodyPr = kid(el, 'bodyPr');
      const inset = (k, d) => (attr(bodyPr, k) != null ? emuToPt(attr(bodyPr, k)) : d);
      part.insets = { l: inset('lIns', 7.2), t: inset('tIns', 3.6), r: inset('rIns', 7.2), b: inset('bIns', 3.6) };
      part.anchor = attr(bodyPr, 'anchor') || 't';
      part.textRect = shapeGeometry(spPr, w, h).rect;
      part.textWidth = Math.max(20, part.textRect[2] - part.textRect[0] - part.insets.l - part.insets.r);
      const textColor = firstColor(kid(style, 'fontRef'), scheme)?.hex || null;
      part.blocks = await convertBlocks(kids(txbx), ctx, { ...env, width: part.textWidth, flow: {}, inBox: true, shapeTextColor: textColor });
    } else if (!fill && !line) continue;
    parts.push(part);
  }
}

const cssLen = (v) => {
  const m = String(v || '').trim().match(/^(-?[\d.]+)(pt|in|cm|mm|px)?$/);
  if (!m) return 0;
  const n = +m[1];
  return { pt: n, in: n * 72, cm: (n * 72) / 2.54, mm: (n * 72) / 25.4, px: n * 0.75 }[m[2] || 'px'];
};
async function collectVml(el, ctx, env, st) {
  for (const shape of [...desc(el, 'shape'), ...desc(el, 'rect'), ...desc(el, 'roundrect')]) {
    const style = Object.fromEntries((attr(shape, 'style') || '').split(';').map(s => s.split(':').map(x => x.trim())).filter(x => x.length === 2));
    const w = cssLen(style.width), h = cssLen(style.height);
    const img = desc(shape, 'imagedata')[0];
    if (img) {
      const data = await imageData(relAttr(img, 'id'), env.rels, ctx, null);
      if (data && w && h) st.items.push({ type: 'image', data, w, h });
      continue;
    }
    const tb = desc(shape, 'txbxContent')[0];
    if (tb) {
      const blocks = await convertBlocks(kids(tb), ctx, { ...env, width: Math.max(20, (w || env.width) - 14.4), flow: {}, inBox: true });
      const fc = attr(shape, 'fillcolor');
      st.items.push({ type: 'box', blocks, w: w || env.width, h, fill: /^#[0-9a-f]{6}$/i.test(fc || '') ? fc.slice(1).toUpperCase() : null });
    }
  }
}

/* ── inline content of a paragraph ─────────────────────────── */
const fieldName = (f) => f.instr.trim().split(/\s+/)[0].toUpperCase();

async function collectInline(el, ctx, env, st) {
  for (const c of el.children) {
    switch (c.localName) {
      case 'r': await collectRun(c, ctx, env, st); break;
      case 'hyperlink': {
        const rel = env.rels[relAttr(c, 'id')];
        const prev = st.link;
        if (rel?.external) st.link = rel.target;
        await collectInline(c, ctx, env, st);
        st.link = prev;
        break;
      }
      case 'fldSimple': {
        const instr = (attr(c, 'instr') || '').trim();
        const name = instr.split(/\s+/)[0].toUpperCase();
        if (name === 'PAGE' || name === 'NUMPAGES') {
          const firstRun = desc(c, 'r')[0];
          st.items.push({ type: 'text', text: name === 'PAGE' ? PAGE_TOKEN : PAGES_TOKEN, rp: firstRun ? runProps(firstRun, st.runBase, ctx) : st.runBase });
        } else {
          const prev = st.link;
          const url = name === 'HYPERLINK' && instr.match(/"([^"]+)"/)?.[1];
          if (url && !/\\l/.test(instr)) st.link = url;
          await collectInline(c, ctx, env, st);
          st.link = prev;
        }
        break;
      }
      case 'smartTag': case 'customXml': case 'ins': case 'moveTo': case 'dir': case 'bdo':
        await collectInline(c, ctx, env, st); break;
      case 'sdt': await collectInline(kid(c, 'sdtContent') || c, ctx, env, st); break;
      case 'AlternateContent': {
        const pick = kid(c, 'Choice') || kid(c, 'Fallback');
        if (pick) await collectInline(pick, ctx, env, st);
        break;
      }
    }
  }
}

async function collectRun(r, ctx, env, st) {
  const rp = runProps(r, st.runBase, ctx);
  const children = [];
  for (const c of r.children) {
    if (c.localName === 'AlternateContent') children.push(...(kid(c, 'Choice') || kid(c, 'Fallback'))?.children || []);
    else children.push(c);
  }
  for (const c of children) {
    const fields = st.fields;
    const top = fields[fields.length - 1];
    if (c.localName === 'fldChar') {
      const type = attr(c, 'fldCharType');
      if (type === 'begin') fields.push({ instr: '', result: false, emitted: false });
      else if (type === 'separate' && top) top.result = true;
      else if (type === 'end' && top) {
        fields.pop();
        const name = fieldName(top);
        if (!top.emitted && (name === 'PAGE' || name === 'NUMPAGES')) st.items.push({ type: 'text', text: name === 'PAGE' ? PAGE_TOKEN : PAGES_TOKEN, rp });
      }
      continue;
    }
    if (c.localName === 'instrText') { if (top && !top.result) top.instr += c.textContent; continue; }
    if (fields.some(f => !f.result)) continue;                  // inside a field instruction
    if (top && /^(PAGE|NUMPAGES)$/.test(fieldName(top))) {
      if (!top.emitted) { st.items.push({ type: 'text', text: fieldName(top) === 'PAGE' ? PAGE_TOKEN : PAGES_TOKEN, rp }); top.emitted = true; }
      continue;
    }
    const hyper = [...fields].reverse().find(f => /^HYPERLINK/i.test(f.instr.trim()) && !/\\l/.test(f.instr));
    const link = hyper?.instr.match(/"([^"]+)"/)?.[1] || st.link;
    if (rp.hidden) continue;
    switch (c.localName) {
      case 't': case 'delText': if (c.localName === 't') st.items.push({ type: 'text', text: c.textContent, rp, link }); break;
      case 'tab': case 'ptab': st.items.push({ type: 'tab', rp }); break;
      case 'br': st.items.push(attr(c, 'type') === 'page' ? { type: 'page' } : { type: 'text', text: '\n', rp }); break;
      case 'cr': st.items.push({ type: 'text', text: '\n', rp }); break;
      case 'noBreakHyphen': st.items.push({ type: 'text', text: '-', rp, link }); break;
      case 'sym': {
        const code = parseInt(attr(c, 'char') || '0', 16);
        st.items.push({ type: 'text', text: mapSymbol(String.fromCharCode(code), attr(c, 'font')), rp: { ...rp, font: 'Arial' } });
        break;
      }
      case 'drawing': await collectDrawing(c, ctx, env, st); break;
      case 'pict': case 'object': await collectVml(c, ctx, env, st); break;
      case 'footnoteReference': case 'endnoteReference': {
        const kind = c.localName === 'footnoteReference' ? 'footnote' : 'endnote';
        st.items.push({ type: 'text', text: ctx.noteRef(kind, attr(c, 'id')), rp: { ...rp, script: 'super' } });
        break;
      }
      case 'footnoteRef': case 'endnoteRef':
        st.items.push({ type: 'text', text: env.noteLabel || '', rp: { ...rp, script: 'super' } });
        break;
    }
  }
}

/* ── paragraphs ────────────────────────────────────────────── */
const indents = (p) => {
  const i = p.ind || {};
  return { left: twipToPt(i.left || 0), right: twipToPt(i.right || 0), firstLine: twipToPt(i.firstLine || 0), hanging: twipToPt(i.hanging || 0) };
};

function spacingOf(p, r, ctx) {
  const sp = p.spacing || {};
  const size = r.size || ctx.defaultSize;
  const before = sp.beforeAuto ? 14 : twipToPt(sp.before || 0);
  const after = sp.afterAuto ? 14 : twipToPt(sp.after || 0);
  let lineHeight = 1;
  if (sp.line > 0) {
    if (!sp.lineRule || sp.lineRule === 'auto') lineHeight = sp.line / 240;
    else {
      lineHeight = twipToPt(sp.line) / (size * fontLineFactor(fontKeyFor(r.font || ctx.defaultFont)));
      if (sp.lineRule === 'atLeast') lineHeight = Math.max(1, lineHeight);
    }
  }
  return { before, after, lineHeight: Math.max(0.5, Math.min(lineHeight, 5)) };
}

function nextTabStop(x, p, ctx, implicitLeft) {
  const stops = (p.tabs || []).filter(t => t.val !== 'bar').map(t => ({ ...t, pos: twipToPt(t.pos) })).sort((a, b) => a.pos - b.pos);
  let best = stops.find(t => t.pos > x + 0.5);
  if (implicitLeft != null && implicitLeft > x + 0.5 && (!best || implicitLeft < best.pos)) best = { pos: implicitLeft, val: 'left' };
  if (best) return best;
  const d = ctx.defaultTabStop;
  return { pos: (Math.floor(x / d + 0.0001) + 1) * d, val: 'left' };
}

const setMargin = (node, idx, add) => {
  node.margin = node.margin ? [...node.margin] : [0, 0, 0, 0];
  node.margin[idx] += add;
};

function boxed(node, p) {
  const b = p.borders || {};
  const vis = (s) => !!(s && !s.none && s.width > 0);
  if (!p.shade && !['top', 'bottom', 'left', 'right'].some(k => vis(b[k]))) return node;
  const outer = node.margin || [0, 0, 0, 0];
  node.margin = [0, 0, 0, 0];
  const sides = [b.left, b.top, b.right, b.bottom];
  const w = (s) => (vis(s) ? s.width : 0);
  return {
    margin: [outer[0] - (vis(b.left) ? b.left.space + b.left.width : 0), outer[1], outer[2], outer[3]],
    table: {
      widths: ['*'],
      body: [[{
        stack: [node],
        fillColor: p.shade && p.shade !== 'FFFFFF' ? '#' + p.shade : undefined,
        border: sides.map(vis),
        borderColor: sides.map(s => '#' + (s?.color || '000000')),
      }]],
    },
    layout: {
      hLineWidth: (i) => (i === 0 ? w(b.top) : w(b.bottom)),
      vLineWidth: (i) => (i === 0 ? w(b.left) : w(b.right)),
      paddingLeft: () => (vis(b.left) ? b.left.space : 0),
      paddingRight: () => (vis(b.right) ? b.right.space : 0),
      paddingTop: () => (vis(b.top) ? b.top.space : 1),
      paddingBottom: () => (vis(b.bottom) ? b.bottom.space : 1),
    },
  };
}

function boxNode(it, width) {
  const line = it.line ? '#' + it.line : null;
  return {
    table: {
      widths: [Math.max(10, width - 14.4 - (line ? 1.5 : 0))],
      body: [[{
        stack: it.blocks.length ? it.blocks : [{ text: ' ' }],
        fillColor: it.fill ? '#' + it.fill : undefined,
        border: [!!line, !!line, !!line, !!line],
        borderColor: [line, line, line, line].map(c => c || '#000000'),
      }]],
      heights: it.h ? [Math.max(0, it.h - 7.2)] : undefined,
    },
    layout: {
      hLineWidth: () => (line ? 0.75 : 0), vLineWidth: () => (line ? 0.75 : 0),
      paddingLeft: () => 7.2, paddingRight: () => 7.2, paddingTop: () => 3.6, paddingBottom: () => 3.6,
    },
  };
}

/* a shape's outline as an SVG node; `pad` leaves room for strokes, arrowheads and rotation */
function shapeSvg(part) {
  if (!part.fill && !part.line) return null;
  const { w, h } = part;
  const geo = shapeGeometry(part.spPr, w, h);
  const lw = part.line ? Math.max(0.25, part.lineWidth) : 0;
  const pad = lw * 7 + 2 + (part.rot ? Math.hypot(w, h) / 2 : 0);
  const out = [];
  for (const p of geo.paths) {
    if (!p.cmds.length) continue;
    const d = toSvgPath(p);
    if (p.fill && part.fill) out.push(`<path d="${d}" fill="#${part.fill}" stroke="none"/>`);
    if (!p.stroke || !part.line) continue;
    out.push(`<path d="${d}" fill="none" stroke="#${part.line}" stroke-width="${lw}" stroke-linejoin="round"/>`);
    if ((part.head || part.tail) && p.cmds[p.cmds.length - 1][0] !== 'Z') {
      const ends = pathEnds(p);
      const heads = [];
      if (ends && part.head) heads.push(arrowHead(part.head.type, ends.start.x, ends.start.y, ends.start.dir, lw, part.head.w, part.head.len));
      if (ends && part.tail) heads.push(arrowHead(part.tail.type, ends.end.x, ends.end.y, ends.end.dir, lw, part.tail.w, part.tail.len));
      for (const hd of heads) {
        out.push(hd.fill
          ? `<path d="${toSvgPath(hd)}" fill="#${part.line}" stroke="none"/>`
          : `<path d="${toSvgPath(hd)}" fill="none" stroke="#${part.line}" stroke-width="${lw}"/>`);
      }
    }
  }
  if (!out.length) return null;
  let transform = `translate(${pad} ${pad})`;
  if (part.rot || part.flipH || part.flipV) {
    transform += ` translate(${w / 2} ${h / 2}) rotate(${part.rot || 0}) scale(${part.flipH ? -1 : 1} ${part.flipV ? -1 : 1}) translate(${-w / 2} ${-h / 2})`;
  }
  const W = w + 2 * pad, H = h + 2 * pad;
  return {
    pad,
    node: { svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><g transform="${transform}">${out.join('')}</g></svg>`, width: W, height: H },
  };
}

/* one drawing part → nodes with their offset from the part's top-left */
function partNodes(part) {
  if (part.kind === 'image') return [{ node: { ...part.data, width: part.w, height: part.h }, dx: 0, dy: 0 }];
  const out = [];
  const svg = shapeSvg(part);
  if (svg) out.push({ node: svg.node, dx: -svg.pad, dy: -svg.pad });
  if (part.kind === 'box') {
    const [l, t, , b] = part.textRect, ins = part.insets;
    const room = Math.max(0, b - t - ins.t - ins.b), used = estimateHeight(part.blocks, part.textWidth);
    const dy = part.anchor === 'ctr' ? (room - used) / 2 : part.anchor === 'b' ? room - used : 0;
    out.push({ node: textFrame(part.blocks, part.textWidth), dx: l + ins.l, dy: t + ins.t + Math.max(0, dy) });
  }
  return out;
}
const textFrame = (blocks, width) => ({
  table: { widths: [width], body: [[{ stack: blocks.length ? blocks : [{ text: ' ' }], border: [false, false, false, false] }]] },
  layout: { hLineWidth: () => 0, vLineWidth: () => 0, paddingLeft: () => 0, paddingRight: () => 0, paddingTop: () => 0, paddingBottom: () => 0 },
});

/* floating objects (in front of / behind text) → positioned nodes, or null to keep them in the flow */
function placeNodes(it, env) {
  const a = it.anchor, pg = env.page;
  if (!a || !pg || env.inCell || env.inBox || !(a.behind || a.wrapNone)) return null;
  const cw = pg.width - pg.left - pg.right, chh = pg.height - pg.top - pg.bottom;
  const H = {
    page: [0, pg.width], margin: [pg.left, cw], column: [pg.left, cw], character: [pg.left, cw], leftMargin: [0, pg.left],
    rightMargin: [pg.width - pg.right, pg.right], insideMargin: [0, pg.left], outsideMargin: [pg.width - pg.right, pg.right],
  };
  const V = {
    page: [0, pg.height], margin: [pg.top, chh], topMargin: [0, pg.top], bottomMargin: [pg.height - pg.bottom, pg.bottom],
    paragraph: [0, 0], line: [0, 0],
  };
  const hr = H[a.hRel], vr = V[a.vRel];
  if (!hr || !vr) return null;
  const place = ([origin, span], off, align, size) => (align
    ? origin + (align === 'center' ? (span - size) / 2 : /right|bottom|outside/.test(align) ? span - size : 0)
    : origin + (off || 0));
  const x = place(hr, a.hOff, a.hAlign, it.w), y = place(vr, a.vOff, a.vAlign, it.h);
  // paragraph-relative objects: pdfmake places detached blocks from the current flow point (left margin, paragraph top)
  const relative = a.vRel === 'paragraph' || a.vRel === 'line';
  const at = (dx, dy, node) => {
    if (relative) node.relativePosition = { x: x - pg.left + dx, y: y + dy };
    else node.absolutePosition = { x: x + dx, y: y + dy };
    return node;
  };
  if (it.type === 'image') return [at(0, 0, { ...it.data, width: it.w, height: it.h })];
  if (it.type === 'box') return [at(0, 0, boxNode(it, it.w))];
  if (it.type === 'drawing') return it.parts.flatMap(part => partNodes(part).map(n => at(part.x + n.dx, part.y + n.dy, n.node)));
  return null;
}

function objectNode(it, geom, align, env) {
  const avail = Math.max(20, env.width - geom.left - geom.right);
  if (it.type === 'image') {
    let w = it.w, h = it.h;
    if (w > avail) { h *= avail / w; w = avail; }
    const left = align === 'left' || align === 'justify';
    return { ...it.data, width: w, height: h, alignment: left ? 'left' : align, margin: [left ? geom.left + Math.max(0, geom.firstLine) : 0, 0, 0, 0] };
  }
  if (it.type === 'drawing') {
    // a block as tall as the drawing, with every part placed inside it
    const shift = align === 'center' ? Math.max(0, (avail - it.w) / 2) : align === 'right' ? Math.max(0, avail - it.w) : 0;
    const stack = it.parts.flatMap(part => partNodes(part).map(n => ({ ...n.node, relativePosition: { x: part.x + n.dx, y: part.y + n.dy } })));
    stack.push({ canvas: [{ type: 'rect', x: 0, y: 0, w: 0.1, h: Math.max(1, it.h), lineWidth: 0.1, strokeOpacity: 0 }] });
    return { stack, margin: [geom.left + shift, 0, 0, 0] };
  }
  const node = boxNode(it, Math.min(it.w || avail, avail));
  node.margin = [geom.left, 0, 0, 0];
  return node;
}

async function tabbedNode(items, o) {
  const { p, marker, geom, align, lineHeight, ctx, env, markRp } = o;
  const segs = [[]];
  if (marker) {
    segs[0].push({ type: 'text', text: marker.text + (marker.suff === 'space' ? ' ' : ''), rp: marker.rp });
    if (marker.suff === 'tab') segs.push([]);
  }
  for (const it of items) {
    if (it.type === 'tab') segs.push([]);
    else if (it.type === 'text') segs[segs.length - 1].push(it);
  }
  const implicit = geom.hanging > 0 ? geom.left : null;
  const cols = [];
  let x = geom.left - geom.hanging + geom.firstLine;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const w = await measureItems(seg, ctx);
    let start = x;
    if (i > 0) {
      const stop = nextTabStop(x, p, ctx, implicit);
      if (stop.val === 'right' || stop.val === 'end') start = Math.max(x, stop.pos - w);
      else if (stop.val === 'center') start = Math.max(x, stop.pos - w / 2);
      else if (stop.val === 'decimal') {
        const cut = [];
        for (const it of seg) {
          const dot = it.text.indexOf('.');
          if (dot === -1) cut.push(it);
          else { cut.push({ ...it, text: it.text.slice(0, dot) }); break; }
        }
        start = Math.max(x, stop.pos - await measureItems(cut, ctx));
      } else start = stop.pos;
      const prev = cols[cols.length - 1];
      if (stop.leader && stop.leader !== 'none' && start - x > 4) {
        const ch = { dot: '.', hyphen: '-', underscore: '_', heavy: '_', middleDot: '·' }[stop.leader] || '.';
        const rp = { ...(prev.items[prev.items.length - 1]?.rp || seg[0]?.rp || markRp), underline: false };
        const unit = await measureItems([{ type: 'text', text: ch, rp }], ctx);
        const n = unit > 0 ? Math.floor((start - x - 2) / unit) : 0;
        if (n > 0) prev.items.push({ type: 'text', text: ch.repeat(n), rp });
      }
      prev.width = start - prev.start;
    }
    cols.push({ start, items: seg });
    x = start + w;
  }
  const origin = cols[0].start;
  const fixed = cols.slice(0, -1).reduce((s, c) => s + c.width, 0);
  if (origin + fixed > env.width - 24) {
    // tab stops beyond the text width: fall back to plain spacing
    const flat = items.map(it => (it.type === 'tab' ? { type: 'text', text: '    ', rp: it.rp } : it));
    return plainNode(flat, { ...o });
  }
  return {
    columns: cols.map((c, i) => ({
      width: i < cols.length - 1 ? Math.max(0.01, c.width) : '*',
      text: c.items.length ? c.items.map(it => textObj(it.text, it.rp, ctx, it.link)) : [textObj(' ', markRp, ctx)],
      noWrap: i < cols.length - 1,
      alignment: i === cols.length - 1 ? align : 'left',
      lineHeight, preserveLeadingSpaces: true,
    })),
    columnGap: 0,
    margin: [origin, 0, geom.right, 0],
  };
}

function plainNode(items, o) {
  const { marker, geom, align, lineHeight, ctx, markRp } = o;
  const objs = [];
  if (marker) objs.push(textObj(marker.text + (marker.suff === 'nothing' ? '' : ' '), marker.rp, ctx));
  for (const it of items) if (it.type === 'text' && it.text) objs.push(textObj(it.text, it.rp, ctx, it.link));
  if (!objs.length) objs.push(textObj(' ', markRp, ctx));
  return {
    text: objs, alignment: align, lineHeight, preserveLeadingSpaces: true,
    margin: [geom.left - geom.hanging, 0, geom.right, 0],
    leadingIndent: geom.firstLine > 0 ? geom.firstLine : undefined,
  };
}

async function textNode(items, o) {
  const hasTab = items.some(i => i.type === 'tab');
  const node = hasTab || o.marker?.suff === 'tab' ? await tabbedNode(items, o) : plainNode(items, o);
  return boxed(node, o.p);
}

async function convertParagraph(pEl, ctx, env) {
  const { p, r, styleId } = paraProps(pEl, ctx, env);
  if (env.shapeTextColor && !r.color) r.color = env.shapeTextColor;
  const markRp = readRPr(kidPath(pEl, 'pPr', 'rPr'), ctx, { ...r, hidden: false });
  const st = { items: [], runBase: r, link: null, fields: [] };
  await collectInline(pEl, ctx, env, st);

  const geom = indents(p);
  let { before, after } = spacingOf(p, r, ctx);
  const { lineHeight } = spacingOf(p, r, ctx);
  const align = p.align || 'left';
  const flow = env.flow || (env.flow = {});
  if (p.contextual && flow.prev?.styleId === styleId) {
    before = 0;
    if (flow.prev.node) flow.prev.node.margin[3] = 0;
  }

  const groups = [[]];
  for (const it of st.items) if (it.type === 'page') groups.push([]); else groups[groups.length - 1].push(it);
  let marker = p.list ? listMarker(ctx, p, r) : null;
  const breaks = !env.inCell && !env.inBox && !env.inHeader;
  const out = [];
  let lastFlow = null;

  for (let gi = 0; gi < groups.length; gi++) {
    const absolute = [], flowItems = [];
    for (const it of groups[gi]) {
      const placed = it.type !== 'text' && it.type !== 'tab' && placeNodes(it, env);
      if (placed) absolute.push(...placed);
      else flowItems.push(it);
    }
    const parts = [[]];
    for (const it of flowItems) {
      if (it.type === 'image' || it.type === 'box' || it.type === 'drawing') parts.push(it, []);
      else parts[parts.length - 1].push(it);
    }
    const hasObjects = parts.length > 1;
    const nodes = [];
    for (const part of parts) {
      if (Array.isArray(part)) {
        const empty = !part.some(i => i.type === 'tab' || (i.type === 'text' && i.text));
        if (empty && hasObjects && !marker) continue;
        nodes.push(await textNode(part, { p, marker, geom, align, lineHeight, ctx, env, markRp }));
        marker = null;
      } else {
        nodes.push(objectNode(part, geom, align, env));
      }
    }
    if (gi === 0) setMargin(nodes[0], 1, before);
    if (gi === groups.length - 1) setMargin(nodes[nodes.length - 1], 3, after);
    if (breaks && (gi > 0 || p.pageBreakBefore)) nodes[0].pageBreak = 'before';
    if (breaks && p.keepNext) nodes[nodes.length - 1].headlineLevel = 1;
    // floating pictures go after a page break so they land on the right page
    if (nodes[0].pageBreak) out.push(nodes[0], ...absolute, ...nodes.slice(1));
    else out.push(...absolute, ...nodes);
    lastFlow = nodes[nodes.length - 1];
  }
  flow.prev = { styleId, node: lastFlow };
  return out;
}

/* ── tables ────────────────────────────────────────────────── */
function readLook(el) {
  if (!el) return { firstRow: true, firstColumn: true, noVBand: true };
  const v = attr(el, 'val');
  const flag = (name, bit) => {
    const a = attr(el, name);
    if (a != null) return /^(1|true|on)$/.test(a);
    return v ? !!(parseInt(v, 16) & bit) : false;
  };
  return {
    firstRow: flag('firstRow', 0x20), lastRow: flag('lastRow', 0x40), firstColumn: flag('firstColumn', 0x80),
    lastColumn: flag('lastColumn', 0x100), noHBand: flag('noHBand', 0x200), noVBand: flag('noVBand', 0x400),
  };
}

function conditionalTypes(ri, col, span, nRows, nCols, look, tp) {
  const t = ['wholeTable'];
  const headRow = look.firstRow && ri === 0, footRow = look.lastRow && ri === nRows - 1;
  const firstCol = look.firstColumn && col === 0, lastCol = look.lastColumn && col + span === nCols;
  if (!look.noVBand && !firstCol && !lastCol) {
    const v = look.firstColumn ? col - 1 : col;
    t.push(Math.floor(v / tp.colBand) % 2 === 0 ? 'band1Vert' : 'band2Vert');
  }
  if (!look.noHBand && !headRow && !footRow) {
    const h = look.firstRow ? ri - 1 : ri;
    t.push(Math.floor(h / tp.rowBand) % 2 === 0 ? 'band1Horz' : 'band2Horz');
  }
  if (firstCol) t.push('firstCol');
  if (lastCol) t.push('lastCol');
  if (headRow) t.push('firstRow');
  if (footRow) t.push('lastRow');
  return t;
}

const flattenTo = (el, name) => {
  const out = [];
  const walk = (node) => {
    for (const c of node.children) {
      if (c.localName === name) out.push(c);
      else if (/^(sdt|sdtContent|customXml|ins|moveTo)$/.test(c.localName)) walk(c);
    }
  };
  walk(el);
  return out;
};

async function convertTable(tbl, ctx, env) {
  const tblPr = kid(tbl, 'tblPr');
  const chain = styleChain(ctx.styles, attr(kid(tblPr, 'tblStyle'), 'val') || ctx.styles.defaultTable);
  const tp = { borders: {}, mar: { left: 5.4, right: 5.4, top: 0, bottom: 0 }, ind: 0, jc: null, shade: null, rowBand: 1, colBand: 1 };
  const readTbl = (el) => {
    for (const c of el?.children || []) {
      switch (c.localName) {
        case 'tblBorders': for (const b of c.children) tp.borders[normSide(b.localName)] = readBorder(b, ctx); break;
        case 'tblCellMar': for (const m of c.children) tp.mar[normSide(m.localName)] = twipToPt(attr(m, 'w')); break;
        case 'tblInd': if (!attr(c, 'type') || attr(c, 'type') === 'dxa') tp.ind = twipToPt(attr(c, 'w')); break;
        case 'jc': tp.jc = attr(c, 'val'); break;
        case 'shd': tp.shade = shadeFill(c, ctx); break;
        case 'tblStyleRowBandSize': tp.rowBand = Math.max(1, num(attr(c, 'val'), 1)); break;
        case 'tblStyleColBandSize': tp.colBand = Math.max(1, num(attr(c, 'val'), 1)); break;
      }
    }
  };
  const layers = {};                                          // conditional type → { pPr, rPr, tcPr, tblPr }
  const layer = (t) => (layers[t] ||= { pPr: [], rPr: [], tcPr: [] });
  for (const s of chain) {
    readTbl(s.tblPr);
    if (s.pPr) layer('wholeTable').pPr.push(s.pPr);
    if (s.rPr) layer('wholeTable').rPr.push(s.rPr);
    if (s.tcPr) layer('wholeTable').tcPr.push(s.tcPr);
    for (const [type, el] of Object.entries(s.cond)) {
      readTbl(type === 'wholeTable' ? kid(el, 'tblPr') : null);
      for (const k of ['pPr', 'rPr', 'tcPr']) if (kid(el, k)) layer(type)[k].push(kid(el, k));
    }
  }
  readTbl(tblPr);
  const look = readLook(kid(tblPr, 'tblLook'));

  const rows = flattenTo(tbl, 'tr').map(tr => {
    const trPr = kid(tr, 'trPr');
    const cells = flattenTo(tr, 'tc');
    return {
      trPr, cells,
      before: num(attr(kid(trPr, 'gridBefore'), 'val')),
      after: num(attr(kid(trPr, 'gridAfter'), 'val')),
      spans: cells.map(tc => Math.max(1, num(attr(kidPath(tc, 'tcPr', 'gridSpan'), 'val'), 1))),
    };
  });
  if (!rows.length) return null;
  let grid = kids(kid(tbl, 'tblGrid'), 'gridCol').map(g => twipToPt(attr(g, 'w')));
  const nCols = Math.max(grid.length, ...rows.map(r => r.before + r.spans.reduce((a, b) => a + b, 0) + r.after), 1);
  if (grid.length < nCols || grid.some(w => !(w > 1))) {
    const known = grid.filter(w => w > 1).reduce((a, b) => a + b, 0);
    const missing = nCols - grid.filter(w => w > 1).length;
    const share = Math.max(24, (env.width - known) / Math.max(1, missing));
    grid = Array.from({ length: nCols }, (_, i) => (grid[i] > 1 ? grid[i] : share));
  }
  const total = grid.reduce((a, b) => a + b, 0);
  const avail = env.width - tp.ind;
  if (total > avail + 2) grid = grid.map(w => (w * avail) / total);

  const nRows = rows.length;
  const body = [], heights = [];
  const vTrack = new Array(nCols).fill(null);
  let headerRows = 0, cantSplit = true;
  const emptyCell = () => ({ text: '', border: [false, false, false, false] });

  for (let ri = 0; ri < nRows; ri++) {
    const { trPr, cells, before, spans } = rows[ri];
    if (onOff(kid(trPr, 'tblHeader')) && headerRows === ri) headerRows++;
    if (!onOff(kid(trPr, 'cantSplit'))) cantSplit = false;
    const trH = kid(trPr, 'trHeight');
    heights.push(trH ? twipToPt(attr(trH, 'val')) : 'auto');
    const row = [];
    let col = 0;
    for (let k = 0; k < before && col < nCols; k++, col++) { row.push(emptyCell()); vTrack[col] = null; }
    for (let ci = 0; ci < cells.length && col < nCols; ci++) {
      const tc = cells[ci];
      const span = Math.min(spans[ci], nCols - col);
      const tcPr = kid(tc, 'tcPr');
      const vm = kid(tcPr, 'vMerge');
      const vmVal = vm ? attr(vm, 'val') || 'continue' : null;
      if (vmVal === 'continue' && vTrack[col]) {
        vTrack[col].rowSpan = (vTrack[col].rowSpan || 1) + 1;
        for (let k = 0; k < span; k++) row.push({});
        col += span;
        continue;
      }
      const types = conditionalTypes(ri, col, span, nRows, nCols, look, tp);
      const tableLayer = { pPr: types.flatMap(t => layers[t]?.pPr || []), rPr: types.flatMap(t => layers[t]?.rPr || []) };
      let fill = tp.shade;
      const b = {};
      for (const el of [...types.flatMap(t => layers[t]?.tcPr || []), tcPr]) {
        const f = shadeFill(kid(el, 'shd'), ctx);
        if (f) fill = f;
        for (const side of kid(el, 'tcBorders')?.children || []) b[normSide(side.localName)] = readBorder(side, ctx);
      }
      const sides = [
        b.left ?? (col === 0 ? tp.borders.left : b.insideV ?? tp.borders.insideV),
        b.top ?? (ri === 0 ? tp.borders.top : b.insideH ?? tp.borders.insideH),
        b.right ?? (col + span === nCols ? tp.borders.right : b.insideV ?? tp.borders.insideV),
        b.bottom ?? (ri === nRows - 1 ? tp.borders.bottom : b.insideH ?? tp.borders.insideH),
      ];
      const vis = (s) => !!(s && !s.none && s.width > 0);
      const cellW = grid.slice(col, col + span).reduce((a, c) => a + c, 0) - tp.mar.left - tp.mar.right;
      const blocks = await convertBlocks(flattenTo(tc, 'p').length || flattenTo(tc, 'tbl').length ? [...tc.children] : [], ctx, {
        ...env, width: Math.max(10, cellW), inCell: true, tableLayer, flow: {},
      });
      const cell = {
        stack: blocks.length ? blocks : [{ text: ' ' }],
        fillColor: fill && fill !== 'FFFFFF' ? '#' + fill : undefined,
        border: sides.map(vis),
        borderColor: sides.map(s => '#' + (s?.color || '000000')),
        _bw: sides.map(s => (vis(s) ? s.width : 0)),
      };
      if (span > 1) cell.colSpan = span;
      row.push(cell);
      for (let k = 1; k < span; k++) row.push({});
      for (let k = 0; k < span; k++) vTrack[col + k] = vmVal === 'restart' ? cell : null;
      col += span;
    }
    while (row.length < nCols) { vTrack[row.length] = null; row.push(emptyCell()); }
    body.push(row);
  }

  const hW = new Array(nRows + 1).fill(0), vW = new Array(nCols + 1).fill(0);
  body.forEach((row, ri) => row.forEach((cell, ci) => {
    if (!cell._bw) return;
    const cs = cell.colSpan || 1, rs = cell.rowSpan || 1;
    vW[ci] = Math.max(vW[ci], cell._bw[0]);
    vW[ci + cs] = Math.max(vW[ci + cs], cell._bw[2]);
    hW[ri] = Math.max(hW[ri], cell._bw[1]);
    hW[Math.min(nRows, ri + rs)] = Math.max(hW[Math.min(nRows, ri + rs)], cell._bw[3]);
    delete cell._bw;
  }));

  const node = {
    table: {
      widths: grid.map(w => Math.max(1, w - tp.mar.left - tp.mar.right)),
      body,
      headerRows: headerRows || undefined,
      dontBreakRows: cantSplit || undefined,
      heights: heights.some(h => h !== 'auto') ? heights : undefined,
    },
    layout: {
      hLineWidth: (i) => hW[i] || 0,
      vLineWidth: (i) => vW[i] || 0,
      paddingLeft: () => tp.mar.left, paddingRight: () => tp.mar.right,
      paddingTop: () => tp.mar.top, paddingBottom: () => tp.mar.bottom,
    },
    margin: [tp.ind, 0, 0, 0],
  };
  if (tp.jc === 'center' || tp.jc === 'right' || tp.jc === 'end') {
    return { columns: [{ width: '*', text: '' }, { width: 'auto', ...node, margin: [0, 0, 0, 0] }, ...(tp.jc === 'center' ? [{ width: '*', text: '' }] : [])], columnGap: 0 };
  }
  return node;
}

/* ── block containers ──────────────────────────────────────── */
async function convertBlocks(elements, ctx, env) {
  const out = [];
  env.flow ||= {};
  let sinceBreath = 0;
  for (const el of elements) {
    // let the page breathe on long documents (and give cancelling somewhere to land)
    if (++sinceBreath >= 40) { sinceBreath = 0; await yieldToUi(ctx.signal); }
    switch (el.localName) {
      case 'p': out.push(...await convertParagraph(el, ctx, env)); break;
      case 'tbl': {
        const t = await convertTable(el, ctx, env);
        if (t) out.push(t);
        env.flow.prev = null;
        break;
      }
      case 'sdt': out.push(...await convertBlocks(kids(kid(el, 'sdtContent')), ctx, env)); break;
      case 'customXml': case 'ins': case 'moveTo': out.push(...await convertBlocks(kids(el), ctx, env)); break;
      case 'AlternateContent': {
        const pick = kid(el, 'Choice') || kid(el, 'Fallback');
        if (pick) out.push(...await convertBlocks(kids(pick), ctx, env));
        break;
      }
    }
  }
  return out;
}

/* ── page setup, headers, footers ──────────────────────────── */
function pageSetup(sectPr) {
  const sz = kid(sectPr, 'pgSz'), mar = kid(sectPr, 'pgMar');
  const width = twipToPt(attr(sz, 'w') ?? 12240), height = twipToPt(attr(sz, 'h') ?? 15840);
  const m = (k, d) => Math.abs(twipToPt(attr(mar, k) ?? d));
  return {
    width, height, landscape: width > height,
    top: m('top', 1440), bottom: m('bottom', 1440), left: m('left', 1440) + m('gutter', 0), right: m('right', 1440),
    header: m('header', 720), footer: m('footer', 720),
    cols: num(attr(kid(sectPr, 'cols'), 'num'), 1),
    type: attr(kid(sectPr, 'type'), 'val') || 'nextPage',
    titlePg: onOff(kid(sectPr, 'titlePg')) || false,
  };
}

function cloneWith(node, n, total) {
  if (typeof node === 'string') return node.split(PAGE_TOKEN).join(String(n)).split(PAGES_TOKEN).join(String(total));
  if (Array.isArray(node)) return node.map(x => cloneWith(x, n, total));
  if (node && typeof node === 'object') {
    const o = {};
    for (const k in node) o[k] = cloneWith(node[k], n, total);
    return o;
  }
  return node;
}

function estimateHeight(nodes, width = 0) {
  const walk = (n) => {
    if (!n || typeof n !== 'object') return 0;
    if (Array.isArray(n)) return n.reduce((sum, x) => sum + walk(x), 0);
    const margins = (n.margin?.[1] || 0) + (n.margin?.[3] || 0);
    if (n.absolutePosition || n.relativePosition) return 0;
    if (n.image || n.svg) return (n.height || 0) + margins;
    if (n.table) return n.table.body.reduce((sum, row) => sum + Math.max(0, ...row.map(c => walk(c.stack || []))), 0) + margins;
    if (n.stack) return walk(n.stack) + margins;
    if (n.columns) return Math.max(0, ...n.columns.map(walk)) + margins;
    const sizes = [];
    let chars = 0;
    const collect = (t) => {
      if (typeof t === 'string') chars += t.length;
      else if (Array.isArray(t)) t.forEach(collect);
      else if (t && typeof t === 'object') { if (t.fontSize) sizes.push(t.fontSize); collect(t.text); }
    };
    collect(n.text);
    const size = Math.max(10, ...sizes);
    let lines = 1 + (JSON.stringify(n.text || '').match(/\\n/g) || []).length;
    if (width > 0) lines = Math.max(lines, Math.ceil((chars * size * 0.5) / width));
    return size * 1.22 * (n.lineHeight || 1) * lines + margins;
  };
  return walk(nodes);
}

async function loadHeaderFooter(kind, sectPr, ctx, page) {
  const refs = {};
  for (const ref of kids(sectPr, kind + 'Reference')) {
    const rel = ctx.rels[relAttr(ref, 'id')];
    if (!rel) continue;
    const doc = await readXml(ctx.zip, rel.target);
    if (!doc) continue;
    const rels = await readRels(ctx.zip, rel.target);
    refs[attr(ref, 'type') || 'default'] = await convertBlocks(kids(doc.documentElement), ctx, {
      rels, width: page.width - page.left - page.right, page, flow: {}, inHeader: true,
    });
  }
  return refs;
}

/* ============================================================
   WORD → PDF
   ============================================================ */
export async function docxToPdf(bytes, { onProgress = () => {}, signal } = {}) {
  onProgress('Reading document…');
  const zip = await openZip(bytes);
  const ctx = await loadPackage(zip);
  ctx.signal = signal;
  const pdfMakeReady = loadLib('pdfmake');

  ctx.noteRef = (kind, id) => {
    const k = kind + ':' + id;
    if (!ctx.noteIds.has(k)) {
      const n = ctx.noteOrder.filter(x => x.kind === kind).length + 1;
      const label = kind === 'endnote' ? formatNumber(n, 'lowerRoman') : String(n);
      ctx.noteIds.set(k, label);
      ctx.noteOrder.push({ kind, id, label });
    }
    return ctx.noteIds.get(k);
  };

  // body → sections (a section ends at a paragraph carrying sectPr)
  const sections = [];
  let current = [];
  for (const el of ctx.body.children) {
    if (el.localName === 'sectPr') continue;
    current.push(el);
    const sp = el.localName === 'p' && kidPath(el, 'pPr', 'sectPr');
    if (sp) { sections.push({ els: current, sectPr: sp }); current = []; }
  }
  sections.push({ els: current, sectPr: kid(ctx.body, 'sectPr') });

  const page = pageSetup(sections[0].sectPr);
  const content = [];
  let prevLandscape = page.landscape;
  for (const [i, sec] of sections.entries()) {
    onProgress(sections.length > 1 ? `Converting section ${i + 1} / ${sections.length}…` : 'Converting content…');
    checkAbort(signal);
    const ps = pageSetup(sec.sectPr);
    if (ps.cols > 1) ctx.notes.add('Multi-column sections are laid out as a single column.');
    const nodes = await convertBlocks(sec.els, ctx, {
      rels: ctx.rels, width: page.width - page.left - page.right, page: { ...ps, left: page.left, right: page.right }, flow: {},
    });
    const first = nodes.find(n => !n.absolutePosition);
    if (i > 0 && first && ps.type !== 'continuous') {
      first.pageBreak = 'before';
      if (ps.landscape !== prevLandscape) first.pageOrientation = ps.landscape ? 'landscape' : 'portrait';
    }
    prevLandscape = ps.landscape;
    content.push(...nodes);
  }

  if (ctx.noteOrder.length) {
    content.push({ canvas: [{ type: 'line', x1: 0, y1: 0, x2: 144, y2: 0, lineWidth: 0.5, lineColor: '#888888' }], margin: [0, 16, 0, 6] });
    const relsCache = {};
    for (const note of ctx.noteOrder) {
      const el = desc(ctx.noteParts[note.kind], note.kind).find(n => attr(n, 'id') === note.id);
      if (!el) continue;
      relsCache[note.kind] ||= await readRels(zip, ctx.notePaths[note.kind]);
      content.push(...await convertBlocks(kids(el), ctx, {
        rels: relsCache[note.kind], width: page.width - page.left - page.right, page, flow: {}, noteLabel: note.label, inBox: true,
      }));
    }
    ctx.notes.add('Footnotes are collected at the end of the document.');
  }

  onProgress('Converting headers & footers…');
  const headers = await loadHeaderFooter('header', sections[0].sectPr, ctx, page);
  const footers = await loadHeaderFooter('footer', sections[0].sectPr, ctx, page);
  const pick = (refs, n) => {
    if (page.titlePg && n === 1) return refs.first || null;
    if (ctx.evenOdd && n % 2 === 0) return refs.even || null;
    return refs.default || null;
  };
  const headerHeight = Math.max(0, ...Object.values(headers).map(n => estimateHeight(n)));
  const footerHeight = Math.max(0, ...Object.values(footers).map(n => estimateHeight(n)));
  const top = Math.max(page.top, headerHeight ? page.header + headerHeight + 4 : 0);
  const bottom = Math.max(page.bottom, footerHeight ? page.footer + footerHeight + 4 : 0);

  // fonts actually used → virtual file system
  onProgress('Loading fonts…');
  ctx.fontsUsed.add(`${fontKeyFor(ctx.defaultFont)}|0|0`);
  const vfs = {}, fonts = {}, byKey = {};
  for (const id of ctx.fontsUsed) {
    const [key, b, i] = id.split('|');
    (byKey[key] ||= []).push([b === '1', i === '1']);
  }
  await Promise.all(Object.entries(byKey).map(async ([key, combos]) => {
    const files = {};
    for (const [b, i] of combos) {
      const name = `${key}-${+b}${+i}.ttf`;
      vfs[name] = bytesToBase64(await fetchFont(key, b, i));
      files[b ? (i ? 'bolditalics' : 'bold') : (i ? 'italics' : 'normal')] = name;
    }
    const any = files.normal || files.bold || files.italics || files.bolditalics;
    fonts[fontDisplayName(key)] = {
      normal: files.normal || any, bold: files.bold || any,
      italics: files.italics || any, bolditalics: files.bolditalics || files.bold || files.italics || any,
    };
  }));

  const exact = /^(calibri|calibri light|cambria|arial|helvetica|times new roman|times|courier new|courier|carlito|caladea|arimo|tinos|cousine|liberation .+)$/i;
  const matched = [...ctx.fontNames].filter(f => f && !exact.test(f) && !/symbol|wingding|webding/i.test(f));
  if (matched.length) ctx.notes.add(`Fonts without a free equivalent were matched by style: ${matched.slice(0, 4).join(', ')}${matched.length > 4 ? '…' : ''}.`);

  const dd = {
    pageSize: { width: page.width, height: page.height },
    pageOrientation: page.landscape ? 'landscape' : 'portrait',
    pageMargins: [page.left, top, page.right, bottom],
    content: content.length ? content : [{ text: ' ' }],
    images: ctx.images,
    info: ctx.info,
    defaultStyle: { font: fontDisplayName(fontKeyFor(ctx.defaultFont)), fontSize: ctx.defaultSize },
    header: Object.keys(headers).length ? (n, total) => {
      const nodes = pick(headers, n);
      return nodes ? { stack: cloneWith(nodes, n, total), margin: [page.left, page.header, page.right, 0] } : null;
    } : undefined,
    footer: Object.keys(footers).length ? (n, total) => {
      const nodes = pick(footers, n);
      if (!nodes) return null;
      return { stack: cloneWith(nodes, n, total), margin: [page.left, Math.max(0, bottom - page.footer - estimateHeight(nodes)), page.right, 0] };
    } : undefined,
  };
  // keep headings with the paragraph that follows (skipped on very long documents: it re-flows)
  if (content.length < 2500) dd.pageBreakBefore = (node, following) => node.headlineLevel === 1 && following.length === 0;

  const pdfMake = await pdfMakeReady;
  checkAbort(signal);
  onProgress('Laying out pages…');
  const out = await new Promise((resolve, reject) => {
    const onError = (ev) => { window.removeEventListener('unhandledrejection', onError); reject(ev.reason instanceof Error ? ev.reason : new Error(String(ev.reason))); };
    window.addEventListener('unhandledrejection', onError);
    try {
      pdfMake.createPdf(dd, null, fonts, vfs).getBuffer((buffer) => {
        window.removeEventListener('unhandledrejection', onError);
        resolve(new Uint8Array(buffer));
      });
    } catch (e) {
      window.removeEventListener('unhandledrejection', onError);
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
  return { bytes: out, notes: [...ctx.notes] };
}
