/* ============================================================
   PDF Studio — convert/shared.js
   Helpers shared by the Office converters:
   · lazy loading of the heavy writer/layout libraries
   · metric-compatible open fonts (Calibri→Carlito, Arial→Arimo…)
   · OOXML reading (zip parts, relationships, XML navigation)
   · DrawingML colour resolution (theme colours + modifiers)
   Everything still runs in the browser tab.
   ============================================================ */

import * as pdfjsLib from 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.7.76/build/pdf.min.mjs';
pdfjsLib.GlobalWorkerOptions.workerSrc ||=
  'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.7.76/build/pdf.worker.min.mjs';
export { pdfjsLib };

/* ── lazy script loading ─────────────────────────────────────
   The writers are large (docx ≈ 800 KB, pdfmake ≈ 1.4 MB), so
   they are only fetched the first time a conversion needs them. */
const LIBS = {
  docx:    ['https://cdn.jsdelivr.net/npm/docx@9.7.1/dist/index.iife.js', 'docx', 'the Word writer'],
  pptx:    ['https://cdn.jsdelivr.net/npm/pptxgenjs@4.0.1/dist/pptxgen.min.js', 'PptxGenJS', 'the PowerPoint writer'],
  pdfmake: ['https://cdn.jsdelivr.net/npm/pdfmake@0.2.23/build/pdfmake.min.js', 'pdfMake', 'the PDF layout engine'],
  fontkit: ['https://cdn.jsdelivr.net/npm/@pdf-lib/fontkit@1.1.1/dist/fontkit.umd.min.js', 'fontkit', 'the font engine'],
};
const scriptCache = new Map();
export function loadLib(key) {
  const [src, globalName, label] = LIBS[key];
  if (globalThis[globalName]) return Promise.resolve(globalThis[globalName]);
  if (!scriptCache.has(src)) {
    scriptCache.set(src, new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => resolve(globalThis[globalName]);
      s.onerror = () => {
        scriptCache.delete(src); s.remove();
        reject(new Error(`Couldn't load ${label} — check your connection and try again`));
      };
      document.head.append(s);
    }));
  }
  return scriptCache.get(src);
}

/* ── metric-compatible fonts ─────────────────────────────────
   Same advance widths as the Microsoft core fonts, so text wraps
   and paginates the way it did in Word / PowerPoint. */
const FONT_PKGS = {
  carlito: ['carlito@0.4.1', 'Carlito', 1.22],  // Calibri
  caladea: ['caladea@0.4.2', 'Caladea', 1.17],  // Cambria
  arimo:   ['arimo@0.4.3',   'Arimo',   1.15],  // Arial / Helvetica
  tinos:   ['tinos@0.4.2',   'Tinos',   1.15],  // Times New Roman
  cousine: ['cousine@0.4.3', 'Cousine', 1.13],  // Courier New
};
export const FONT_KEYS = Object.keys(FONT_PKGS);

export function fontUrl(key, bold, italic) {
  const [pkg, name] = FONT_PKGS[key];
  const v = (bold ? '700Bold' : '400Regular') + (italic ? '_Italic' : '');
  return `https://cdn.jsdelivr.net/npm/@expo-google-fonts/${pkg}/${v}/${name}_${v}.ttf`;
}
export const fontDisplayName = (key) => FONT_PKGS[key][1];
/* Word's "single" line height for the family, as a multiple of font size */
export const fontLineFactor = (key) => FONT_PKGS[key][2];

export function fontKeyFor(family = '') {
  const f = String(family).toLowerCase();
  if (/calibri|carlito/.test(f)) return 'carlito';
  if (/cambria|caladea/.test(f)) return 'caladea';
  if (/courier|consol|mono|menlo|monaco|lucida console|typewriter|cousine|\bcode\b/.test(f)) return 'cousine';
  if (!/sans/.test(f) &&
      /times|georgia|garamond|palatino|antiqua|baskerville|serif|roman|minion|constantia|schoolbook|bodoni|didot|goudy|tinos|book|mincho|song|charter|caslon/.test(f)) return 'tinos';
  return 'arimo';
}

const fontCache = new Map();
export function fetchFont(key, bold, italic) {
  const url = fontUrl(key, bold, italic);
  if (!fontCache.has(url)) {
    fontCache.set(url, fetch(url)
      .then(r => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); })
      .catch(() => { fontCache.delete(url); throw new Error("Couldn't load fonts — check your connection and try again"); }));
  }
  return fontCache.get(url);
}

/* text width with the real font metrics (tab stops, markers, wrapping) */
const measureFonts = new Map();
export async function loadMeasureFont(key, bold, italic) {
  const fk = await loadLib('fontkit');
  const id = `${key}|${!!bold}|${!!italic}`;
  if (!measureFonts.has(id)) {
    measureFonts.set(id, fetchFont(key, bold, italic).then(buf => fk.create(new Uint8Array(buf))));
  }
  return measureFonts.get(id);
}
export async function measureText(text, key, bold, italic, size) {
  if (!text) return 0;
  const font = await loadMeasureFont(key, bold, italic);
  return (font.layout(text).advanceWidth / font.unitsPerEm) * size;
}

/* ── units ─────────────────────────────────────────────────── */
export const EMU_PER_PT = 12700;
export const emuToPt = (v) => (+v || 0) / EMU_PER_PT;
export const twipToPt = (v) => (+v || 0) / 20;

/* ── OOXML: zip parts + relationships ──────────────────────── */
export async function openZip(bytes) {
  try { return await JSZip.loadAsync(bytes); }
  catch { throw new Error("That file isn't a valid Office document (older .doc/.ppt files need to be re-saved as .docx/.pptx)"); }
}

const parser = new DOMParser();
export async function readXml(zip, path) {
  const f = path && zip.file(path);
  if (!f) return null;
  const doc = parser.parseFromString(await f.async('string'), 'application/xml');
  return doc.getElementsByTagName('parsererror').length ? null : doc;
}

export function resolvePart(fromPart, target) {
  if (!target) return null;
  if (target.startsWith('/')) return target.slice(1);
  const parts = fromPart.split('/'); parts.pop();
  for (const seg of target.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg && seg !== '.') parts.push(seg);
  }
  return parts.join('/');
}

export async function readRels(zip, partPath) {
  const dir = partPath.split('/');
  const file = dir.pop();
  const doc = await readXml(zip, [...dir, '_rels', file + '.rels'].join('/'));
  const rels = {};
  if (!doc) return rels;
  for (const r of doc.getElementsByTagName('Relationship')) {
    const external = r.getAttribute('TargetMode') === 'External';
    const target = r.getAttribute('Target');
    rels[r.getAttribute('Id')] = {
      type: (r.getAttribute('Type') || '').split('/').pop(),
      target: external ? target : resolvePart(partPath, target),
      external,
    };
  }
  return rels;
}
export const relOfType = (rels, type) => Object.values(rels).find(r => r.type === type) || null;

/* ── XML navigation by local name (prefix-agnostic) ────────── */
export const kids = (el, name) => (el ? [...el.children].filter(c => !name || c.localName === name) : []);
export const kid = (el, name) => (el ? [...el.children].find(c => c.localName === name) || null : null);
export function kidPath(el, ...names) {
  for (const n of names) { el = kid(el, n); if (!el) return null; }
  return el;
}
export const desc = (el, name) => (el ? [...el.getElementsByTagNameNS('*', name)] : []);

/* attribute by local name, preferring an un-prefixed one */
export function attr(el, name) {
  if (!el) return null;
  if (el.hasAttribute(name)) return el.getAttribute(name);
  for (const a of el.attributes) if (a.localName === name) return a.value;
  return null;
}
/* relationship attribute (r:id, r:embed, r:link) */
export function relAttr(el, name) {
  if (!el) return null;
  for (const a of el.attributes) {
    if (a.localName === name && a.namespaceURI && /relationships$/.test(a.namespaceURI)) return a.value;
  }
  return null;
}
export const num = (v, d = 0) => (v == null || v === '' || isNaN(+v) ? d : +v);
/* OOXML on/off: <w:b/>, <w:b w:val="0"/>, <a:rPr b="1"> */
export function onOff(el, dflt = true) {
  if (!el) return null;
  const v = attr(el, 'val');
  if (v == null) return dflt;
  return !(v === '0' || v === 'false' || v === 'off' || v === 'none');
}

/* ── colours ───────────────────────────────────────────────── */
export function hexToRgb(hex) {
  const h = String(hex).replace('#', '');
  if (!/^[0-9a-f]{6}$/i.test(h)) return null;
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
export const rgbToHex = (r, g, b) =>
  [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase();

const toLin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const fromLin = (c) => 255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0; const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h /= 6;
  }
  return [h, s, l];
}
function hslToRgb(h, s, l) {
  if (!s) return [l * 255, l * 255, l * 255];
  const hue = (p, q, t) => {
    if (t < 0) t += 1; if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  return [hue(p, q, h + 1 / 3) * 255, hue(p, q, h) * 255, hue(p, q, h - 1 / 3) * 255];
}

const PRESET_COLORS = {
  black: '000000', white: 'FFFFFF', red: 'FF0000', green: '008000', blue: '0000FF', yellow: 'FFFF00',
  gray: '808080', grey: '808080', darkGray: 'A9A9A9', lightGray: 'D3D3D3', orange: 'FFA500', navy: '000080',
  silver: 'C0C0C0', maroon: '800000', purple: '800080', teal: '008080', cyan: '00FFFF', magenta: 'FF00FF',
};

/* Resolve a DrawingML colour element (srgbClr / schemeClr / sysClr / prstClr / scrgbClr / hslClr)
   → { hex:'RRGGBB', alpha:0..1 } or null.
   `scheme(name)` maps scheme names (accent1, tx1, bg1, phClr…) to hex. */
export function drawingColor(el, scheme) {
  if (!el) return null;
  let rgb = null;
  switch (el.localName) {
    case 'srgbClr': rgb = hexToRgb(attr(el, 'val')); break;
    case 'sysClr': rgb = hexToRgb(attr(el, 'lastClr') || (attr(el, 'val') === 'window' ? 'FFFFFF' : '000000')); break;
    case 'prstClr': rgb = hexToRgb(PRESET_COLORS[attr(el, 'val')] || '000000'); break;
    case 'schemeClr': { const h = scheme?.(attr(el, 'val')); rgb = h ? hexToRgb(h) : null; break; }
    case 'scrgbClr': rgb = ['r', 'g', 'b'].map(k => fromLin(num(attr(el, k)) / 100000)); break;
    case 'hslClr': rgb = hslToRgb(num(attr(el, 'hue')) / 21600000, num(attr(el, 'sat')) / 100000, num(attr(el, 'lum')) / 100000); break;
    default: return null;
  }
  if (!rgb) return null;
  let [r, g, b] = rgb; let alpha = 1;
  for (const m of el.children) {
    const v = num(attr(m, 'val')) / 100000;
    switch (m.localName) {
      case 'alpha': alpha = v; break;
      case 'alphaMod': alpha *= v; break;
      case 'tint': [r, g, b] = [r, g, b].map(c => fromLin(1 - (1 - toLin(c)) * v)); break;
      case 'shade': [r, g, b] = [r, g, b].map(c => fromLin(toLin(c) * v)); break;
      case 'lumMod': case 'lumOff': case 'satMod': case 'hueOff': {
        const hsl = rgbToHsl(r, g, b);
        if (m.localName === 'lumMod') hsl[2] = hsl[2] * v;
        if (m.localName === 'lumOff') hsl[2] = hsl[2] + v;
        if (m.localName === 'satMod') hsl[1] = hsl[1] * v;
        if (m.localName === 'hueOff') hsl[0] = (hsl[0] + num(attr(m, 'val')) / 21600000 + 1) % 1;
        hsl[1] = Math.min(1, Math.max(0, hsl[1])); hsl[2] = Math.min(1, Math.max(0, hsl[2]));
        [r, g, b] = hslToRgb(...hsl);
        break;
      }
      case 'gray': { const y = 0.299 * r + 0.587 * g + 0.114 * b; r = g = b = y; break; }
      case 'inv': r = 255 - r; g = 255 - g; b = 255 - b; break;
      case 'comp': { const hsl = rgbToHsl(r, g, b); hsl[0] = (hsl[0] + 0.5) % 1; [r, g, b] = hslToRgb(...hsl); break; }
    }
  }
  return { hex: rgbToHex(r, g, b), alpha: Math.max(0, Math.min(1, alpha)) };
}
/* first colour child of a fill-ish element (solidFill, gs, …) */
export function firstColor(el, scheme) {
  for (const c of el?.children || []) {
    const col = drawingColor(c, scheme);
    if (col) return col;
  }
  return null;
}

/* ── theme (shared by Word + PowerPoint) ───────────────────── */
export function parseTheme(doc) {
  const theme = { colors: {}, majorFont: '', minorFont: '', fillStyles: [], bgFillStyles: [], lineStyles: [] };
  if (!doc) return theme;
  const scheme = desc(doc, 'clrScheme')[0];
  for (const c of scheme?.children || []) {
    const col = drawingColor(c.children[0], null);
    if (col) theme.colors[c.localName] = col.hex;
  }
  const fontScheme = desc(doc, 'fontScheme')[0];
  theme.majorFont = attr(kidPath(fontScheme, 'majorFont', 'latin'), 'typeface') || '';
  theme.minorFont = attr(kidPath(fontScheme, 'minorFont', 'latin'), 'typeface') || '';
  const fmt = desc(doc, 'fmtScheme')[0];
  theme.fillStyles = kids(kid(fmt, 'fillStyleLst'));
  theme.bgFillStyles = kids(kid(fmt, 'bgFillStyleLst'));
  theme.lineStyles = kids(kid(fmt, 'lnStyleLst'));
  return theme;
}

/* ── misc ──────────────────────────────────────────────────── */
export function canvasToBytes(canvas, type = 'image/jpeg', quality = 0.9) {
  return new Promise((resolve, reject) => canvas.toBlob(async (b) => {
    if (!b) return reject(new Error('Could not encode image'));
    resolve(new Uint8Array(await b.arrayBuffer()));
  }, type, quality));
}

export function bytesToBase64(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(bin);
}
export const bytesToDataUrl = (bytes, mime) => `data:${mime};base64,${bytesToBase64(bytes)}`;

/* decode any browser-readable picture; optional crop in fractions {l,t,r,b} */
export async function decodeImage(bytes, mime, crop) {
  const bmp = await createImageBitmap(new Blob([bytes], { type: mime }));
  const sx = Math.round(bmp.width * (crop?.l || 0)), sy = Math.round(bmp.height * (crop?.t || 0));
  const sw = Math.max(1, Math.round(bmp.width * (1 - (crop?.l || 0) - (crop?.r || 0))));
  const sh = Math.max(1, Math.round(bmp.height * (1 - (crop?.t || 0) - (crop?.b || 0))));
  const c = document.createElement('canvas');
  c.width = sw; c.height = sh;
  c.getContext('2d').drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
  bmp.close?.();
  return c;
}

/* strip C0 control characters that PDF text and XML can't carry (keeps tab/newline) */
const CONTROL_RE = new RegExp('[' + String.fromCharCode(0) + '-' + String.fromCharCode(8) +
  String.fromCharCode(11) + String.fromCharCode(12) + String.fromCharCode(14) + '-' + String.fromCharCode(31) + ']', 'g');
export const stripControl = (s) => String(s).replace(CONTROL_RE, '');

/* ── symbol fonts + characters the bundled fonts lack ───────── */
/* Symbol / Wingdings code points → Unicode the bundled fonts can draw */
const SYMBOL_FONT = {
  symbol: {
    0xb7: '•', 0xa7: '♣', 0xa8: '♦', 0xa9: '♥', 0xaa: '♠', 0xd2: '®', 0xd3: '©', 0xd4: '™', 0xae: '→', 0xac: '←',
    0xb0: '°', 0xb1: '±', 0xb4: '×', 0xb8: '÷', 0xa3: '≤', 0xb3: '≥', 0xb9: '≠', 0xa5: '∞', 0x2d: '−', 0xd6: '√',
    0x61: 'α', 0x62: 'β', 0x67: 'γ', 0x64: 'δ', 0x6d: 'μ', 0x70: 'π', 0x73: 'σ', 0x57: 'Ω',
  },
  wingdings: {
    0xa7: '▪', 0xa8: '□', 0x6e: '■', 0x6f: '□', 0x71: '□', 0x75: '♦', 0x76: '♦', 0x77: '♦', 0xd8: '►',
    0xe0: '→', 0xe8: '→', 0xf0: '→', 0xfc: '√', 0xfe: '√', 0xfb: '×', 0x9f: '•', 0x6c: '●', 0xa1: '○', 0x4a: '☺',
  },
};
export const isPua = (c) => c >= 0xf000 && c <= 0xf0ff;

export function mapSymbol(text, font) {
  const table = /symbol/i.test(font || '') ? SYMBOL_FONT.symbol
    : /wingding|webding/i.test(font || '') ? SYMBOL_FONT.wingdings : null;
  let out = '';
  for (const ch of text) {
    let code = ch.codePointAt(0);
    const pua = isPua(code);
    if (pua) code -= 0xf000;
    if (table) out += table[code] || (pua || code > 0x7f ? '•' : ch);
    else out += pua ? (SYMBOL_FONT.symbol[code] || SYMBOL_FONT.wingdings[code] || '•') : ch;
  }
  return out;
}

/* characters the bundled fonts lack, swapped for close equivalents */
const NORMALIZE = new Map([[0x2011, '-'], [0xad, ''], [0x200b, ''], [0xfeff, ''], [0x2610, '□'], [0x2611, '■'], [0x2612, '■'], [0x25c6, '♦'], [0x2756, '♦'], [0x27a2, '►'], [0x2713, '√'], [0x2714, '√']]);
export function normalizeText(s) {
  let out = '';
  for (const ch of s) {
    const r = NORMALIZE.get(ch.codePointAt(0));
    out += r === undefined ? ch : r;
  }
  return stripControl(out);
}

/* ── cancellation ────────────────────────────────────────────
   Converters check the signal where they already yield, so a long
   job stops at the next page, slide or block boundary. */
export class Cancelled extends Error {
  constructor() { super('Conversion cancelled'); this.name = 'Cancelled'; }
}
export function checkAbort(signal) {
  if (signal?.aborted) throw new Cancelled();
}
export const yieldToUi = (signal) => new Promise((resolve, reject) => setTimeout(() => {
  if (signal?.aborted) reject(new Cancelled());
  else resolve();
}, 0));
