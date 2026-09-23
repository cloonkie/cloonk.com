/* ============================================================
   PDF Studio — convert/pptx-to-pdf.js
   PowerPoint (.pptx) → PDF, entirely in the browser.

   Each slide is drawn with pdf-lib as vector content: the slide
   master → layout → slide inheritance (placeholders, text styles,
   colour maps, backgrounds), preset and custom shapes, groups,
   connectors with arrowheads, gradients, pictures (cropped,
   transparent), tables, SmartArt drawings and text laid out with
   metric-compatible fonts — so the text stays real and selectable.
   ============================================================ */

import {
  loadLib, openZip, readXml, readRels, relOfType, kids, kid, kidPath, desc, attr, relAttr, num,
  parseTheme, firstColor, fontKeyFor, fontLineFactor, fetchFont, hexToRgb,
  decodeImage, canvasToBytes, yieldToUi, checkAbort, isPua, mapSymbol, normalizeText,
} from './shared.js';
import { shapeGeometry, presetGeometry, pathEnds, arrowHead } from './geometry.js';

const PL = globalThis.PDFLib;
const EMU = 12700;
const pt = (v) => (+v || 0) / EMU;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const truthy = (v) => v === '1' || v === 'true' || v === 'on';

/* ── 2D affine matrices in the y-down slide space ──────────── */
const IDENTITY = [1, 0, 0, 1, 0, 0];
const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const translate = (x, y) => [1, 0, 0, 1, x, y];
const rotate = (deg) => {
  const r = (deg * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
  return [c, s, -s, c, 0, 0];
};
const scale = (sx, sy) => [sx, 0, 0, sy, 0, 0];
const applyM = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const ROOT_TF = { M: IDENTITY, map: (x, y, w, h) => [x, y, w, h] };

function readXfrm(xfrm) {
  const off = kid(xfrm, 'off'), ext = kid(xfrm, 'ext');
  return {
    x: pt(attr(off, 'x')), y: pt(attr(off, 'y')), w: pt(attr(ext, 'cx')), h: pt(attr(ext, 'cy')),
    rot: num(attr(xfrm, 'rot')) / 60000, flipH: truthy(attr(xfrm, 'flipH')), flipV: truthy(attr(xfrm, 'flipV')),
  };
}

/* local frame of a shape: origin at its top-left, y down, w×h */
function shapeMatrix(tf, b, { flips = true, extraRot = 0 } = {}) {
  const [x, y, w, h] = tf.map(b.x, b.y, b.w, b.h);
  let m = mul(tf.M, translate(x + w / 2, y + h / 2));
  const rot = b.rot + extraRot + (!flips && b.flipV ? 180 : 0);
  if (rot) m = mul(m, rotate(rot));
  if (flips && (b.flipH || b.flipV)) m = mul(m, scale(b.flipH ? -1 : 1, b.flipV ? -1 : 1));
  return { m: mul(m, translate(-w / 2, -h / 2)), w, h };
}

/* ── package parts ─────────────────────────────────────────── */
async function loadPart(deck, path) {
  if (!path) return null;
  if (!deck.parts.has(path)) {
    deck.parts.set(path, (async () => {
      const doc = await readXml(deck.zip, path);
      if (!doc) return null;
      const root = doc.documentElement;
      const cSld = kid(root, 'cSld');
      return { path, root, rels: await readRels(deck.zip, path), spTree: kid(cSld, 'spTree'), bg: kid(cSld, 'bg') };
    })());
  }
  return deck.parts.get(path);
}

const attrsOf = (el) => (el ? Object.fromEntries([...el.attributes].map(a => [a.localName, a.value])) : null);

function phOf(el) {
  const nv = kids(el).find(c => c.localName.startsWith('nv'));
  const ph = kidPath(nv, 'nvPr', 'ph');
  return ph ? { type: attr(ph, 'type') || 'obj', idx: attr(ph, 'idx') } : null;
}
function indexPlaceholders(spTree) {
  const index = { byIdx: {}, byType: {} };
  for (const el of kids(spTree)) {
    const ph = phOf(el);
    if (!ph) continue;
    if (ph.idx != null && !index.byIdx[ph.idx]) index.byIdx[ph.idx] = el;
    if (!index.byType[ph.type]) index.byType[ph.type] = el;
  }
  return index;
}
const masterType = (t) => (t === 'ctrTitle' || t === 'title' ? 'title'
  : /^(dt|ftr|sldNum|hdr)$/.test(t) ? t : 'body');
const styleClass = (t) => (t === 'title' ? 'titleStyle' : t === 'body' ? 'bodyStyle' : 'otherStyle');

async function loadMaster(deck, path) {
  const m = await loadPart(deck, path);
  if (!m || m.ph) return m;
  m.theme = parseTheme(await readXml(deck.zip, relOfType(m.rels, 'theme')?.target));
  m.clrMap = attrsOf(kid(m.root, 'clrMap')) || {};
  const tx = kid(m.root, 'txStyles');
  m.txStyles = { titleStyle: kid(tx, 'titleStyle'), bodyStyle: kid(tx, 'bodyStyle'), otherStyle: kid(tx, 'otherStyle') };
  m.ph = indexPlaceholders(m.spTree);
  return m;
}
async function loadLayout(deck, path) {
  const l = await loadPart(deck, path);
  if (!l || l.ph) return l;
  l.master = await loadMaster(deck, relOfType(l.rels, 'slideMaster')?.target);
  l.ph = indexPlaceholders(l.spTree);
  l.clrMapOvr = attrsOf(kidPath(l.root, 'clrMapOvr', 'overrideClrMapping'));
  l.showMasterSp = attr(l.root, 'showMasterSp') !== '0';
  return l;
}
async function loadSlide(deck, path) {
  const s = await loadPart(deck, path);
  if (!s) return null;
  s.layout = await loadLayout(deck, relOfType(s.rels, 'slideLayout')?.target);
  s.master = s.layout?.master || null;
  s.clrMapOvr = attrsOf(kidPath(s.root, 'clrMapOvr', 'overrideClrMapping'));
  s.showMasterSp = attr(s.root, 'showMasterSp') !== '0';
  s.hidden = attr(s.root, 'show') === '0';
  return s;
}

/* the layout + master placeholders a slide placeholder inherits from */
function inheritance(ph, part, ctx) {
  if (!ph) return { lay: null, mas: null, type: null };
  let lay = null, mas = null;
  const layout = part.kind === 'slide' ? ctx.layout : null;
  const master = ctx.master;
  if (layout) {
    if (ph.idx != null) lay = layout.ph.byIdx[ph.idx] || null;
    if (!lay) {
      lay = layout.ph.byType[ph.type] || null;
      if (!lay && (ph.type === 'title' || ph.type === 'ctrTitle')) lay = layout.ph.byType.title || layout.ph.byType.ctrTitle || null;
    }
  }
  const baseType = masterType((lay && phOf(lay).type) || ph.type);
  if (part.kind !== 'master' && master) mas = master.ph.byType[baseType] || null;
  if (part.kind === 'layout') lay = null;
  return { lay, mas, type: baseType };
}

/* ── colours, fills, lines ─────────────────────────────────── */
function makeScheme(theme, clrMap) {
  return (name) => theme.colors[clrMap[name] || name] || theme.colors[name] || null;
}
const withPh = (ctx, ph) => (name) => (name === 'phClr' ? ph : ctx.scheme(name));

const FILL_TAGS = new Set(['noFill', 'solidFill', 'gradFill', 'blipFill', 'pattFill', 'grpFill']);
const fillElement = (parent) => kids(parent).find(c => FILL_TAGS.has(c.localName)) || null;

const fractions = (el) => (el ? {
  l: num(attr(el, 'l')) / 100000, t: num(attr(el, 't')) / 100000, r: num(attr(el, 'r')) / 100000, b: num(attr(el, 'b')) / 100000,
} : null);

function readFill(el, ctx, part, ph = null) {
  if (!el) return null;
  const scheme = withPh(ctx, ph);
  switch (el.localName) {
    case 'noFill': return { type: 'none' };
    case 'solidFill': {
      const c = firstColor(el, scheme);
      return c ? { type: 'solid', hex: c.hex, alpha: c.alpha } : { type: 'none' };
    }
    case 'gradFill': {
      const stops = kids(kid(el, 'gsLst'), 'gs')
        .map(gs => ({ pos: clamp(num(attr(gs, 'pos')) / 100000, 0, 1), color: firstColor(gs, scheme) }))
        .filter(s => s.color).sort((a, b) => a.pos - b.pos);
      if (!stops.length) return { type: 'none' };
      if (stops.length === 1) return { type: 'solid', hex: stops[0].color.hex, alpha: stops[0].color.alpha };
      const lin = kid(el, 'lin'), path = kid(el, 'path');
      return {
        type: 'grad', stops,
        angle: lin ? num(attr(lin, 'ang')) / 60000 : 0,
        scaled: truthy(attr(lin, 'scaled')),
        path: path ? attr(path, 'path') || 'circle' : null,
        focus: fractions(kid(path, 'fillToRect')),
      };
    }
    case 'blipFill': {
      const blip = kid(el, 'blip');
      const amt = kid(blip, 'alphaModFix');
      return {
        type: 'image', part, rid: relAttr(blip, 'embed') || relAttr(blip, 'link'),
        alpha: amt ? num(attr(amt, 'amt'), 100000) / 100000 : 1,
        crop: fractions(kid(el, 'srcRect')),
        stretch: fractions(kidPath(el, 'stretch', 'fillRect')),
      };
    }
    case 'pattFill': {
      const fg = firstColor(kid(el, 'fgClr'), scheme), bg = firstColor(kid(el, 'bgClr'), scheme);
      if (!fg && !bg) return { type: 'none' };
      if (!fg || !bg) return { type: 'solid', hex: (fg || bg).hex, alpha: 1 };
      const prst = attr(el, 'prst') || '';
      const k = /^pct(\d+)/.test(prst) ? +prst.match(/^pct(\d+)/)[1] / 100 : /^dk/.test(prst) ? 0.5 : /^lt/.test(prst) ? 0.2 : /^(solid|sm|lg)/.test(prst) ? 0.5 : 0.3;
      const a = hexToRgb(fg.hex), b = hexToRgb(bg.hex);
      return { type: 'solid', hex: a.map((v, i) => Math.round(v * k + b[i] * (1 - k)).toString(16).padStart(2, '0')).join('').toUpperCase(), alpha: 1 };
    }
    case 'grpFill': return { type: 'group' };
  }
  return null;
}

function styleFill(style, ctx) {
  const ref = kid(style, 'fillRef');
  if (!ref) return null;
  const idx = num(attr(ref, 'idx'));
  if (!idx) return { type: 'none' };
  const ph = firstColor(ref, ctx.scheme)?.hex || null;
  const el = idx >= 1000 ? ctx.theme.bgFillStyles[idx - 1001] : ctx.theme.fillStyles[idx - 1];
  return readFill(el, ctx, null, ph);
}

function applyLn(line, ln, ctx, ph) {
  if (attr(ln, 'w') != null) line.width = pt(attr(ln, 'w'));
  if (attr(ln, 'cap')) line.cap = attr(ln, 'cap');
  const f = fillElement(ln);
  if (f) line.fill = readFill(f, ctx, null, ph);
  const dash = kid(ln, 'prstDash');
  if (dash) line.dash = attr(dash, 'val');
  if (kid(ln, 'round')) line.join = 'round';
  else if (kid(ln, 'bevel')) line.join = 'bevel';
  else if (kid(ln, 'miter')) line.join = 'miter';
  for (const [tag, key] of [['headEnd', 'head'], ['tailEnd', 'tail']]) {
    const e = kid(ln, tag);
    if (!e) continue;
    const type = attr(e, 'type');
    line[key] = type && type !== 'none' ? { type, w: attr(e, 'w') || 'med', len: attr(e, 'len') || 'med' } : null;
  }
}
function readLine(lnEls, style, ctx) {
  const line = { width: 0.75, fill: null, dash: null, cap: 'flat', join: 'round', head: null, tail: null };
  const ref = kid(style, 'lnRef');
  if (ref && num(attr(ref, 'idx')) > 0) {
    const themeLn = ctx.theme.lineStyles[num(attr(ref, 'idx')) - 1];
    if (themeLn) applyLn(line, themeLn, ctx, firstColor(ref, ctx.scheme)?.hex || null);
  }
  for (const ln of [].concat(lnEls).filter(Boolean)) applyLn(line, ln, ctx, null);
  return line.fill && line.fill.type !== 'none' ? line : null;
}

/* ── painting ──────────────────────────────────────────────── */
const DASHES = {
  dash: [4, 3], dot: [1, 3], lgDash: [8, 3], dashDot: [4, 3, 1, 3], lgDashDot: [8, 3, 1, 3], lgDashDotDot: [8, 3, 1, 3, 1, 3],
  sysDash: [3, 1], sysDot: [1, 1], sysDashDot: [3, 1, 1, 1], sysDashDotDot: [3, 1, 1, 1, 1, 1],
};
const rgbOf = (hex) => hexToRgb(hex || '000000').map(v => v / 255);

function pathOps(cmds) {
  const ops = [];
  for (const c of cmds) {
    if (c.slice(1).some(v => !Number.isFinite(v))) continue;
    if (c[0] === 'M') ops.push(PL.moveTo(c[1], c[2]));
    else if (c[0] === 'L') ops.push(PL.lineTo(c[1], c[2]));
    else if (c[0] === 'C') ops.push(PL.appendBezierCurve(c[1], c[2], c[3], c[4], c[5], c[6]));
    else ops.push(PL.closePath());
  }
  return ops;
}
const cm = (m) => PL.concatTransformationMatrix(m[0], m[1], m[2], m[3], m[4], m[5]);

class Painter {
  constructor(deck, pdf, page) {
    this.deck = deck; this.pdf = pdf; this.page = page;
    this.gsCache = new Map(); this.shadings = 0;
  }
  ops(...o) { this.page.pushOperators(...o); }
  alpha(fill = 1, stroke = 1) {
    fill = clamp(fill, 0, 1); stroke = clamp(stroke, 0, 1);
    if (fill > 0.999 && stroke > 0.999) return [];
    const key = fill.toFixed(3) + '|' + stroke.toFixed(3);
    if (!this.gsCache.has(key)) {
      this.gsCache.set(key, this.page.node.newExtGState('GS', this.pdf.context.obj({ Type: 'ExtGState', ca: fill, CA: stroke })));
    }
    return [PL.setGraphicsState(this.gsCache.get(key))];
  }
  shading(fill, w, h) {
    const { context } = this.pdf;
    const stops = fill.stops.map(s => ({ pos: s.pos, c: rgbOf(s.color.hex) }));
    if (stops[0].pos > 0) stops.unshift({ ...stops[0], pos: 0 });
    if (stops[stops.length - 1].pos < 1) stops.push({ ...stops[stops.length - 1], pos: 1 });
    for (let i = 1; i < stops.length; i++) if (stops[i].pos <= stops[i - 1].pos) stops[i].pos = stops[i - 1].pos + 1e-4;
    const top = stops[stops.length - 1].pos;
    const seg = (a, b) => context.obj({ FunctionType: 2, Domain: [0, 1], C0: a.c, C1: b.c, N: 1 });
    const fn = stops.length === 2 ? seg(stops[0], stops[1]) : context.obj({
      FunctionType: 3, Domain: [0, top],
      Functions: stops.slice(1).map((s, i) => seg(stops[i], s)),
      Bounds: stops.slice(1, -1).map(s => s.pos),
      Encode: stops.slice(1).flatMap(() => [0, 1]),
    });
    let dict;
    if (fill.path) {
      const f = fill.focus || { l: 0.5, t: 0.5, r: 0.5, b: 0.5 };
      const cx = (w * (f.l + 1 - f.r)) / 2, cy = (h * (f.t + 1 - f.b)) / 2;
      const r = Math.max(...[[0, 0], [w, 0], [0, h], [w, h]].map(([x, y]) => Math.hypot(x - cx, y - cy)), 1);
      dict = { ShadingType: 3, ColorSpace: 'DeviceRGB', Coords: [cx, cy, 0, cx, cy, r * top], Function: fn, Extend: [true, true] };
    } else {
      let a = (fill.angle * Math.PI) / 180;
      if (fill.scaled && w && h) a = Math.atan2(Math.sin(a) * h, Math.cos(a) * w);
      const dx = Math.cos(a), dy = Math.sin(a), half = (Math.abs(w * dx) + Math.abs(h * dy)) / 2;
      dict = { ShadingType: 2, ColorSpace: 'DeviceRGB', Coords: [w / 2 - half * dx, h / 2 - half * dy, w / 2 - half * dx + 2 * half * dx * top, h / 2 - half * dy + 2 * half * dy * top], Function: fn, Extend: [true, true] };
    }
    const ref = context.register(context.obj(dict));
    const { Resources } = this.page.node.normalizedEntries();
    let dir = Resources.lookupMaybe(PL.PDFName.of('Shading'), PL.PDFDict);
    if (!dir) { dir = context.obj({}); Resources.set(PL.PDFName.of('Shading'), dir); }
    const key = 'Sh' + (++this.shadings);
    dir.set(PL.PDFName.of(key), ref);
    return PL.PDFOperator.of('sh', [PL.PDFName.of(key)]);
  }

  async fill(m, paths, fill, w, h) {
    if (!fill || fill.type === 'none' || fill.type === 'group') return;
    const shape = paths.filter(p => p.fill && p.cmds.length).flatMap(p => pathOps(p.cmds));
    if (!shape.length) return;
    if (fill.type === 'solid') {
      this.ops(PL.pushGraphicsState(), cm(m), ...this.alpha(fill.alpha), PL.setFillingRgbColor(...rgbOf(fill.hex)), ...shape, PL.fill(), PL.popGraphicsState());
    } else if (fill.type === 'grad') {
      const a = fill.stops.reduce((s, x) => s + x.color.alpha, 0) / fill.stops.length;
      this.ops(PL.pushGraphicsState(), cm(m), ...this.alpha(a), ...shape, PL.clip(), PL.endPath(), this.shading(fill, w, h), PL.popGraphicsState());
    } else if (fill.type === 'image') {
      const img = await this.deck.image(fill.part, fill.rid);
      if (!img) return;
      const s = fill.stretch || { l: 0, t: 0, r: 0, b: 0 };
      const box = { x: w * s.l, y: h * s.t, w: w * (1 - s.l - s.r), h: h * (1 - s.t - s.b) };
      this.ops(PL.pushGraphicsState(), cm(m), ...shape, PL.clip(), PL.endPath());
      this.drawImage(img, box, fill.crop, fill.alpha);
      this.ops(PL.popGraphicsState());
    }
  }

  drawImage(img, box, crop, alpha = 1) {
    const c = crop || { l: 0, t: 0, r: 0, b: 0 };
    const fw = 1 - c.l - c.r, fh = 1 - c.t - c.b;
    if (fw <= 0 || fh <= 0 || !(box.w > 0) || !(box.h > 0)) return;
    const dw = box.w / fw, dh = box.h / fh;
    const x = box.x - c.l * dw, y = box.y - c.t * dh;
    this.ops(PL.pushGraphicsState(), PL.concatTransformationMatrix(dw, 0, 0, -dh, x, y + dh));
    this.page.drawImage(img, { x: 0, y: 0, width: 1, height: 1, opacity: alpha < 0.999 ? alpha : undefined });
    this.ops(PL.popGraphicsState());
  }

  stroke(m, paths, line) {
    if (!line) return;
    const color = line.fill.type === 'solid' ? line.fill : line.fill.type === 'grad' ? { hex: line.fill.stops[0].color.hex, alpha: line.fill.stops[0].color.alpha } : null;
    if (!color) return;
    const open = paths.filter(p => p.stroke && p.cmds.length);
    if (!open.length) return;
    const w = line.width;
    const cap = { rnd: PL.LineCapStyle.Round, sq: PL.LineCapStyle.Projecting }[line.cap] ?? PL.LineCapStyle.Butt;
    const join = { round: PL.LineJoinStyle.Round, bevel: PL.LineJoinStyle.Bevel }[line.join] ?? PL.LineJoinStyle.Miter;
    const dash = DASHES[line.dash];
    const ops = [PL.pushGraphicsState(), cm(m), ...this.alpha(1, color.alpha), PL.setStrokingRgbColor(...rgbOf(color.hex)),
      PL.setLineWidth(w), PL.setLineCap(cap), PL.setLineJoin(join)];
    if (dash) ops.push(PL.setDashPattern(dash.map(d => d * Math.max(w, 0.5)), 0));
    for (const p of open) ops.push(...pathOps(p.cmds), PL.stroke());
    const heads = [];
    for (const p of open) {
      if (p.cmds[p.cmds.length - 1][0] === 'Z' || (!line.head && !line.tail)) continue;
      const ends = pathEnds(p);
      if (!ends) continue;
      if (line.head) heads.push(arrowHead(line.head.type, ends.start.x, ends.start.y, ends.start.dir, w, line.head.w, line.head.len));
      if (line.tail) heads.push(arrowHead(line.tail.type, ends.end.x, ends.end.y, ends.end.dir, w, line.tail.w, line.tail.len));
    }
    if (heads.length) {
      ops.push(PL.setDashPattern([], 0), ...this.alpha(color.alpha, color.alpha), PL.setFillingRgbColor(...rgbOf(color.hex)));
      for (const hd of heads) ops.push(...pathOps(hd.cmds), hd.fill ? PL.fill() : PL.stroke());
    }
    ops.push(PL.popGraphicsState());
    this.ops(...ops);
  }
}

/* ── pictures ──────────────────────────────────────────────── */
async function decodeAny(bytes, mime) {
  try { return await decodeImage(bytes, mime); } catch { /* try an <img> next (SVG) */ }
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  try {
    const im = new Image();
    im.src = url;
    await im.decode();
    const c = document.createElement('canvas');
    c.width = im.naturalWidth || 300; c.height = im.naturalHeight || 150;
    if (mime === 'image/svg+xml') {
      const k = Math.min(4, 2000 / Math.max(c.width, c.height));
      if (k > 1) { c.width = Math.round(c.width * k); c.height = Math.round(c.height * k); }
    }
    c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
    return c;
  } finally {
    URL.revokeObjectURL(url);
  }
}
const IMAGE_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', jpe: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml', tif: 'image/tiff', tiff: 'image/tiff' };

/* ── text ──────────────────────────────────────────────────── */
const CJK = new RegExp('[' + String.fromCharCode(0x2e80) + '-' + String.fromCharCode(0x9fff) + String.fromCharCode(0xac00) + '-' +
  String.fromCharCode(0xd7af) + String.fromCharCode(0xf900) + '-' + String.fromCharCode(0xfaff) + String.fromCharCode(0xff00) + '-' + String.fromCharCode(0xffef) + ']');
const RTL = new RegExp('[' + String.fromCharCode(0x0590) + '-' + String.fromCharCode(0x08ff) + ']');

function spacingOf(el) {
  const pct = kid(el, 'spcPct'), pts = kid(el, 'spcPts');
  if (pct) return { pct: num(attr(pct, 'val')) / 100000 };
  if (pts) return { pts: num(attr(pts, 'val')) / 100 };
  return null;
}

function applyPPr(el, p) {
  if (!el) return;
  if (attr(el, 'marL') != null) p.marL = pt(attr(el, 'marL'));
  if (attr(el, 'indent') != null) p.indent = pt(attr(el, 'indent'));
  if (attr(el, 'algn')) p.algn = attr(el, 'algn');
  if (attr(el, 'defTabSz') != null) p.defTab = pt(attr(el, 'defTabSz')) || p.defTab;
  for (const c of el.children) {
    switch (c.localName) {
      case 'lnSpc': p.lnSpc = spacingOf(c) || p.lnSpc; break;
      case 'spcBef': p.spcBef = spacingOf(c) || p.spcBef; break;
      case 'spcAft': p.spcAft = spacingOf(c) || p.spcAft; break;
      case 'buClrTx': p.buColor = null; break;
      case 'buClr': p.buColor = c; break;
      case 'buSzTx': p.buSize = null; break;
      case 'buSzPct': p.buSize = { pct: num(attr(c, 'val'), 100000) / 100000 }; break;
      case 'buSzPts': p.buSize = { pts: num(attr(c, 'val')) / 100 }; break;
      case 'buFontTx': p.buFont = null; break;
      case 'buFont': p.buFont = attr(c, 'typeface'); break;
      case 'buNone': p.bu = { type: 'none' }; break;
      case 'buChar': p.bu = { type: 'char', char: attr(c, 'char') || '•' }; break;
      case 'buBlip': p.bu = { type: 'char', char: '•' }; break;
      case 'buAutoNum': p.bu = { type: 'auto', scheme: attr(c, 'type') || 'arabicPeriod', start: num(attr(c, 'startAt'), 1) }; break;
      case 'defRPr': p.rPr.push(c); break;
    }
  }
}

function applyRPr(el, r, ctx, part) {
  if (!el) return;
  if (el.nodeType !== 1) { Object.assign(r, el); return; }        // pseudo layer (fontRef, table text style)
  if (attr(el, 'sz') != null) r.size = num(attr(el, 'sz')) / 100;
  if (attr(el, 'b') != null) r.bold = truthy(attr(el, 'b'));
  if (attr(el, 'i') != null) r.italic = truthy(attr(el, 'i'));
  if (attr(el, 'u') != null) r.underline = attr(el, 'u') !== 'none';
  if (attr(el, 'strike') != null) r.strike = attr(el, 'strike') !== 'noStrike';
  if (attr(el, 'baseline') != null) r.baseline = num(attr(el, 'baseline')) / 100000;
  if (attr(el, 'cap') != null) r.cap = attr(el, 'cap');
  if (attr(el, 'spc') != null) r.spc = num(attr(el, 'spc')) / 100;
  for (const c of el.children) {
    switch (c.localName) {
      case 'latin': if (attr(c, 'typeface')) r.font = attr(c, 'typeface'); break;
      case 'sym': if (attr(c, 'typeface')) r.sym = attr(c, 'typeface'); break;
      case 'solidFill': case 'gradFill': case 'noFill': case 'pattFill': r.fill = readFill(c, ctx, part); break;
      case 'highlight': r.highlight = firstColor(c, ctx.scheme)?.hex || null; break;
      case 'hlinkClick': {
        const rel = part?.rels[relAttr(c, 'id')];
        if (rel?.external && /^(https?|mailto|ftp):/i.test(rel.target)) r.link = rel.target;
        break;
      }
    }
  }
}

function baseRun(ctx) {
  const tx1 = ctx.scheme('tx1');
  return {
    size: 18, bold: false, italic: false, underline: false, strike: false, baseline: 0, cap: 'none', spc: 0,
    font: null, sym: null, fill: tx1 ? { type: 'solid', hex: tx1, alpha: 1 } : null, highlight: null, link: null,
  };
}

/* level properties from a chain of list styles (lowest priority first) */
function levelProps(layers, lvl) {
  const p = {
    marL: 0, indent: 0, algn: 'l', defTab: 72, lnSpc: { pct: 1 }, spcBef: { pts: 0 }, spcAft: { pts: 0 },
    bu: { type: 'none' }, buColor: null, buSize: null, buFont: null, rPr: [],
  };
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.list) {
      applyPPr(kid(layer.list, 'defPPr'), p);
      applyPPr(kid(layer.list, `lvl${lvl + 1}pPr`), p);
    } else if (layer.run) {
      p.rPr.push(layer.run);
    }
  }
  return p;
}

function resolveFont(r, ctx) {
  let face = r.font || '+mn-lt';
  if (/^\+mj/.test(face)) face = ctx.theme.majorFont || 'Calibri Light';
  else if (/^\+mn/.test(face)) face = ctx.theme.minorFont || 'Calibri';
  return face;
}

const AUTONUM = (n, scheme) => {
  const roman = (v) => {
    const map = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
    let out = '';
    for (const [k, s] of map) while (v >= k) { out += s; v -= k; }
    return out;
  };
  const alpha = (v) => String.fromCharCode(65 + ((v - 1) % 26)).repeat(Math.floor((v - 1) / 26) + 1);
  const m = scheme.match(/^(arabic|romanUc|romanLc|alphaUc|alphaLc)(Period|ParenR|ParenBoth|Plain|Minus)?/);
  if (!m) return n + '.';
  let s = m[1] === 'arabic' ? String(n) : m[1] === 'romanUc' ? roman(n) : m[1] === 'romanLc' ? roman(n).toLowerCase()
    : m[1] === 'alphaUc' ? alpha(n) : alpha(n).toLowerCase();
  if (m[2] === 'Period') s += '.';
  else if (m[2] === 'ParenR') s += ')';
  else if (m[2] === 'ParenBoth') s = '(' + s + ')';
  else if (m[2] === 'Minus') s = '- ' + s + ' -';
  return s;
};

/* text body → paragraphs of styled runs */
function buildParagraphs(txBody, layers, ctx, part, fontScale) {
  const paras = [];
  const counters = [];
  let prevLvl = -1;
  for (const pEl of kids(txBody, 'p')) {
    const pPr = kid(pEl, 'pPr');
    const lvl = clamp(num(attr(pPr, 'lvl')), 0, 8);
    const props = levelProps(layers, lvl);
    applyPPr(pPr, props);
    const base = baseRun(ctx);
    for (const e of props.rPr) applyRPr(e, base, ctx, part);
    const runs = [];
    const addRun = (el, text) => {
      const r = { ...base };
      applyRPr(kid(el, 'rPr'), r, ctx, part);
      if (r.link) {
        const h = ctx.scheme('hlink');
        if (h) r.fill = { type: 'solid', hex: h, alpha: 1 };
        r.underline = true;
      }
      r.size = Math.max(1, r.size * fontScale);
      runs.push({ text, r });
    };
    for (const c of pEl.children) {
      if (c.localName === 'r') addRun(c, kid(c, 't')?.textContent || '');
      else if (c.localName === 'br') addRun(c, '\n');
      else if (c.localName === 'fld') {
        const type = attr(c, 'type') || '';
        addRun(c, type === 'slidenum' ? String(ctx.slideNo) : kid(c, 't')?.textContent || '');
      }
    }
    const endR = { ...base };
    applyRPr(kid(pEl, 'endParaRPr'), endR, ctx, part);
    endR.size = Math.max(1, endR.size * fontScale);

    const hasText = runs.some(x => x.text && x.text !== '\n');
    // automatic numbering: counters continue per level, deeper levels restart after a shallower paragraph
    let label = null;
    if (props.bu.type === 'auto' && hasText) {
      for (let k = lvl + 1; k < counters.length; k++) counters[k] = null;
      const c = counters[lvl];
      counters[lvl] = c && c.scheme === props.bu.scheme && prevLvl >= lvl ? { ...c, n: c.n + 1 } : { scheme: props.bu.scheme, n: props.bu.start };
      label = AUTONUM(counters[lvl].n, props.bu.scheme);
    } else if (hasText) {
      counters[lvl] = null;
      for (let k = lvl + 1; k < counters.length; k++) counters[k] = null;
    }
    if (hasText) prevLvl = lvl;
    paras.push({ props, runs, endR, hasText, label, lvl });
  }
  return paras;
}

/* fonts: embed lazily, subset.
   pdf-lib's fontkit writes subset glyph offsets in the short loca format,
   which only holds even offsets, but copies odd-length glyphs unpadded —
   every later glyph then lands mid-outline and browsers reject the font.
   Padding each copied glyph to an even length fixes it. */
let subsetterPatched = false;
function patchSubsetter(fontkit, bytes) {
  if (subsetterPatched) return;
  const proto = Object.getPrototypeOf(fontkit.create(bytes.slice(0)).createSubset());
  const addGlyph = proto._addGlyph;
  if (typeof addGlyph !== 'function') return;
  proto._addGlyph = function (gid) {
    const index = addGlyph.call(this, gid);
    const last = this.glyf.length - 1, glyph = this.glyf[last];
    if (glyph && glyph.length % 2) {
      const Ctor = glyph.constructor;
      const padded = typeof Ctor.alloc === 'function' ? Ctor.alloc(glyph.length + 1) : new Ctor(glyph.length + 1);
      padded.set(glyph);
      this.glyf[last] = padded;
      this.offset += 1;
    }
    return index;
  };
  subsetterPatched = true;
}

function fontFor(r, ctx, text) {
  let face = resolveFont(r, ctx);
  let symbol = false;
  if (/symbol|wingding|webding/i.test(face) || (r.sym && [...text].some(ch => isPua(ch.codePointAt(0))))) { symbol = true; face = 'Arial'; }
  else if ([...text].some(ch => isPua(ch.codePointAt(0)))) symbol = true;
  return { key: fontKeyFor(face), face, symbol, bold: !!r.bold, italic: !!r.italic };
}

async function embedFont(ctx, key, bold, italic) {
  const id = `${key}|${+bold}|${+italic}`;
  if (!ctx.deck.fonts.has(id)) {
    ctx.deck.fonts.set(id, (async () => {
      const bytes = new Uint8Array(await fetchFont(key, bold, italic));
      patchSubsetter(ctx.deck.fontkit, bytes);
      // pdf-lib's subsetter can write into the buffer it's given; keep the shared cache pristine
      const font = await ctx.deck.pdf.embedFont(bytes.slice(0), { subset: true });
      const fk = font.embedder?.font;
      const upm = fk?.unitsPerEm || 1000;
      return {
        key, font, fk,
        descent: fk ? Math.abs(fk.descent) / upm : 0.22,
        ascent: fk ? fk.ascent / upm : 0.9,
        widths: new Map(),
      };
    })());
  }
  return ctx.deck.fonts.get(id);
}
function measure(f, text, size, spc) {
  let w = f.widths.get(text);
  if (w === undefined) { w = f.font.widthOfTextAtSize(text, 1); f.widths.set(text, w); }
  return w * size + (spc || 0) * [...text].length;
}

const EXACT_FONTS = /^(calibri|calibri light|cambria|arial|helvetica|times new roman|times|courier new|courier|carlito|caladea|arimo|tinos|cousine|liberation .+)$/i;

/* split runs into measured tokens */
async function tokenize(paras, ctx) {
  for (const para of paras) {
    para.tokens = [];
    for (const run of para.runs) {
      const r = run.r;
      let text = normalizeText(run.text);
      if (r.cap === 'all' || r.cap === 'small') text = text.toUpperCase();
      const spec = fontFor(r, ctx, text);
      if (spec.symbol) text = mapSymbol(text, r.sym || resolveFont(r, ctx));
      if (!spec.symbol && spec.face && !EXACT_FONTS.test(spec.face)) ctx.deck.substituted.add(spec.face);
      const f = await embedFont(ctx, spec.key, spec.bold, spec.italic);
      let size = r.size * (r.cap === 'small' ? 0.8 : 1);
      if (r.baseline) size *= 2 / 3;
      const push = (t, kind) => para.tokens.push({ text: t, kind, run: r, f, size, rise: r.size * r.baseline, width: kind === 'br' || kind === 'tab' ? 0 : measure(f, t, size, r.spc) });
      let word = '';
      const flush = () => { if (word) { push(word, 'word'); word = ''; } };
      for (const ch of text) {
        const code = ch.codePointAt(0);
        if (code >= 0x370 && f.fk && !f.fk.hasGlyphForCodePoint(code)) {
          ctx.deck.notes.add(RTL.test(ch) || CJK.test(ch)
            ? 'Some characters (e.g. Arabic, Chinese, Japanese or Korean) aren’t in the bundled fonts and may be missing.'
            : 'A few symbols aren’t in the bundled fonts and may show as blanks.');
        }
        if (ch === '\n') { flush(); push('', 'br'); }
        else if (ch === '\t') { flush(); push('', 'tab'); }
        else if (/\s/.test(ch)) {
          flush();
          const last = para.tokens[para.tokens.length - 1];
          if (last && last.kind === 'space' && last.run === r) { last.text += ch; last.width = measure(f, last.text, size, r.spc); }
          else push(ch, 'space');
        } else if (CJK.test(ch)) { flush(); push(ch, 'cjk'); }
        else {
          word += ch;
          if (ch === '-' || ch === '/') flush();
        }
      }
      flush();
    }
    // tokens that continue a word across runs must stay together
    for (let i = 1; i < para.tokens.length; i++) {
      const a = para.tokens[i - 1], b = para.tokens[i];
      b.glue = a.kind === 'word' && b.kind === 'word' && a.run !== b.run && !/[-/]$/.test(a.text);
    }
    // bullet
    para.bullet = null;
    const bu = para.props.bu;
    if (para.hasText && bu.type !== 'none') {
      const first = para.runs.find(x => x.text && x.text !== '\n')?.r || para.endR;
      let text = bu.type === 'auto' ? para.label : bu.char;
      let face = bu.type === 'char' && para.props.buFont ? para.props.buFont : resolveFont(first, ctx);
      if (/^\+mj/.test(face)) face = ctx.theme.majorFont; else if (/^\+mn/.test(face)) face = ctx.theme.minorFont;
      if (/symbol|wingding|webding/i.test(face || '') || [...text].some(ch => isPua(ch.codePointAt(0)))) { text = mapSymbol(text, face); face = 'Arial'; }
      text = normalizeText(text);
      const size = para.props.buSize?.pts ?? first.size * (para.props.buSize?.pct ?? 1);
      const f = await embedFont(ctx, fontKeyFor(face), bu.type === 'auto' ? !!first.bold : false, false);
      const color = para.props.buColor ? firstColor(para.props.buColor, ctx.scheme) : null;
      para.bullet = {
        text, f, size, width: measure(f, text, size, 0),
        fill: color ? { type: 'solid', hex: color.hex, alpha: color.alpha } : first.fill,
      };
    }
  }
}

const lineMetrics = (items, fallbackRun, fallbackF, spacing, reduction) => {
  let factor = 0, descent = 0, size = 0;
  const consider = (f, s, key) => {
    factor = Math.max(factor, fontLineFactor(key) * s);
    descent = Math.max(descent, f.descent * s);
    size = Math.max(size, s);
  };
  for (const it of items) if (it.f) consider(it.f, it.size, it.key);
  if (!size && fallbackF) consider(fallbackF, fallbackRun.size, fallbackF.key);
  const height = spacing.pts != null ? spacing.pts : factor * Math.max(0.1, spacing.pct - reduction);
  return { height, descent, size };
};

/* paragraphs → positioned lines inside a box of the given width */
function layoutParagraphs(paras, width, { wrap, reduction }) {
  const lines = [];
  let y = 0;
  paras.forEach((para, pi) => {
    const P = para.props;
    const refSize = (para.tokens.find(t => t.kind === 'word' || t.kind === 'cjk')?.size) || para.endR.size;
    const space = (s) => (s.pts != null ? s.pts : s.pct * refSize * 1.2);
    if (pi > 0) y += space(P.spcBef);
    const bullet = para.bullet;
    let firstStart = Math.max(0, P.marL + P.indent), bulletX = null;
    if (bullet) {
      bulletX = Math.max(0, P.marL + P.indent);
      firstStart = bulletX + bullet.width > P.marL ? bulletX + bullet.width + bullet.size * 0.3 : P.marL;
    }
    const paraLines = [];
    let line = null;
    const newLine = (start) => { line = { start, items: [], x: start, forced: false }; paraLines.push(line); };
    newLine(firstStart);
    const tokens = para.tokens;
    for (let i = 0; i < tokens.length;) {
      const t = tokens[i];
      if (t.kind === 'br') { line.forced = true; newLine(P.marL); i++; continue; }
      if (t.kind === 'tab') {
        const rel = line.x - line.start, stop = (Math.floor(rel / P.defTab + 1e-6) + 1) * P.defTab;
        line.items.push({ ...t, x: line.x, width: line.start + stop - line.x, key: t.f && fontKeyOf(t) });
        line.x = line.start + stop; i++; continue;
      }
      if (t.kind === 'space') {
        if (line.items.length || paraLines.length === 1) { line.items.push({ ...t, x: line.x, key: fontKeyOf(t) }); line.x += t.width; }
        i++; continue;
      }
      const group = [t];
      let j = i + 1;
      while (j < tokens.length && tokens[j].glue) group.push(tokens[j++]);
      const gw = group.reduce((s, g) => s + g.width, 0);
      const content = line.items.some(it => it.kind !== 'space');
      if (wrap && content && line.x + gw > width + 0.01) {
        while (line.items.length && line.items[line.items.length - 1].kind === 'space') line.items.pop();
        newLine(P.marL);
      }
      if (wrap && gw > width - line.x + 0.01 && !line.items.some(it => it.kind !== 'space')) {
        // a single word wider than the box: break it by characters
        for (const g of group) {
          let chunk = '';
          for (const ch of g.text) {
            const w = measure(g.f, chunk + ch, g.size, g.run.spc);
            if (chunk && line.x + w > width + 0.01) {
              const cw = measure(g.f, chunk, g.size, g.run.spc);
              line.items.push({ ...g, text: chunk, width: cw, x: line.x, key: fontKeyOf(g) });
              newLine(P.marL);
              chunk = ch;
            } else chunk += ch;
          }
          if (chunk) {
            const cw = measure(g.f, chunk, g.size, g.run.spc);
            line.items.push({ ...g, text: chunk, width: cw, x: line.x, key: fontKeyOf(g) });
            line.x += cw;
          }
        }
      } else {
        for (const g of group) { line.items.push({ ...g, x: line.x, key: fontKeyOf(g) }); line.x += g.width; }
      }
      i = j;
    }
    paraLines.forEach((ln, li) => {
      let end = ln.items.length;
      while (end > 0 && ln.items[end - 1].kind === 'space') end--;
      const visible = ln.items.slice(0, end);
      const right = visible.length ? visible[visible.length - 1].x + visible[visible.length - 1].width : ln.start;
      const lm = lineMetrics(ln.items, para.endR, para.tokens[0]?.f || bullet?.f, P.lnSpc, reduction);
      if (li === 0 && bullet) {
        const bm = lineMetrics([{ f: bullet.f, size: bullet.size, key: 'arimo' }], null, null, P.lnSpc, reduction);
        lm.height = Math.max(lm.height, ln.items.length ? 0 : bm.height);
      }
      let height = lm.height;
      if (!ln.items.length && !(li === 0 && bullet)) {
        const f = para.tokens[0]?.f;
        height = (f ? fontLineFactor(fontKeyOf({ f })) : 1.2) * para.endR.size * (P.lnSpc.pts != null ? 1 : Math.max(0.1, P.lnSpc.pct - reduction));
        if (P.lnSpc.pts != null) height = P.lnSpc.pts;
      }
      const descent = lm.descent || para.endR.size * 0.22;
      let shift = 0, gap = 0;
      const lastOfPara = li === paraLines.length - 1;
      if (P.algn === 'ctr') shift = (width - right) / 2;
      else if (P.algn === 'r') shift = width - right;
      else if ((P.algn === 'just' && !lastOfPara && !ln.forced) || P.algn === 'dist') {
        const spaces = visible.filter(it => it.kind === 'space').length;
        if (spaces && wrap) gap = Math.max(0, width - right) / spaces;
      }
      lines.push({
        top: y, height, baseline: y + height - descent, items: visible, shift, gap,
        bullet: li === 0 && bullet ? { ...bullet, x: bulletX } : null,
        right,
      });
      y += height;
    });
    y += space(P.spcAft);
  });
  return { lines, height: y };
}
function fontKeyOf(t) {
  return t.f?.key || 'carlito';
}

async function drawTextBody(ctx, txBody, layers, part, m, box, bodyPr) {
  const fontScale = bodyPr.fontScale, reduction = bodyPr.lnSpcReduction;
  const paras = buildParagraphs(txBody, layers, ctx, part, fontScale || 1);
  if (!paras.some(p => p.hasText)) return;
  await tokenize(paras, ctx);
  const { lines, height } = layoutParagraphs(paras, box.w, { wrap: bodyPr.wrap, reduction });
  let dy = 0;
  if (bodyPr.anchor === 'ctr') dy = (box.h - height) / 2;
  else if (bodyPr.anchor === 'b') dy = box.h - height;
  const painter = ctx.painter;
  for (const ln of lines) {
    const baseY = box.y + dy + ln.baseline;
    const ops = [];
    const decorations = [];
    // highlight behind text
    for (const it of ln.items) {
      if (it.run.highlight) {
        const x = box.x + ln.shift + it.x;
        decorations.push({ hex: it.run.highlight, alpha: 1, x, y: baseY - it.size * 0.95 - it.rise, w: it.width, h: it.size * 1.2, under: true });
      }
    }
    for (const d of decorations.filter(x => x.under)) {
      ops.push(PL.pushGraphicsState(), cm(m), PL.setFillingRgbColor(...rgbOf(d.hex)), PL.rectangle(d.x, d.y, d.w, d.h), PL.fill(), PL.popGraphicsState());
    }
    if (ops.length) painter.ops(...ops);
    painter.ops(PL.pushGraphicsState(), cm(m), PL.concatTransformationMatrix(1, 0, 0, -1, box.x + ln.shift, baseY));
    if (ln.bullet?.fill && ln.bullet.fill.type !== 'none') {
      const b = ln.bullet, col = colorOfFill(b.fill);
      if (col) ctx.page.drawText(b.text, { x: b.x, y: 0, size: b.size, font: b.f.font, color: PL.rgb(...rgbOf(col.hex)), opacity: col.alpha < 0.999 ? col.alpha : undefined });
    }
    let extra = 0;
    for (const it of ln.items) {
      const x = it.x + extra;
      if (it.kind === 'space') { extra += ln.gap; continue; }
      if (it.kind === 'tab' || !it.text) continue;
      const col = colorOfFill(it.run.fill);
      if (!col) continue;
      if (it.run.spc) painter.ops(PL.setCharacterSpacing(it.run.spc));
      ctx.page.drawText(it.text, { x, y: it.rise, size: it.size, font: it.f.font, color: PL.rgb(...rgbOf(col.hex)), opacity: col.alpha < 0.999 ? col.alpha : undefined });
      if (it.run.spc) painter.ops(PL.setCharacterSpacing(0));
      const thick = Math.max(0.5, it.size * 0.055);
      const deco = [];
      if (it.run.underline) deco.push(-it.size * 0.13 - thick / 2);
      if (it.run.strike) deco.push(it.size * 0.3);
      for (const dyy of deco) {
        painter.ops(...painter.alpha(col.alpha), PL.setFillingRgbColor(...rgbOf(col.hex)), PL.rectangle(x, dyy + it.rise, it.width, thick), PL.fill());
      }
      if (it.run.link) ctx.links.push({ m: mul(m, [1, 0, 0, -1, box.x + ln.shift, baseY]), x, y0: -it.size * 0.25, x1: x + it.width, y1: it.size * 0.95, url: it.run.link });
    }
    painter.ops(PL.popGraphicsState());
  }
}
function colorOfFill(fill) {
  if (!fill || fill.type === 'none') return null;
  if (fill.type === 'solid') return fill;
  if (fill.type === 'grad') return { hex: fill.stops[0].color.hex, alpha: fill.stops[0].color.alpha };
  return null;
}

/* merged body properties along the placeholder chain */
function bodyProps(bodyPrs) {
  const out = { lIns: 7.2, tIns: 3.6, rIns: 7.2, bIns: 3.6, wrap: true, anchor: 't', vert: 'horz', fontScale: 1, lnSpcReduction: 0 };
  for (const b of bodyPrs) {
    if (!b) continue;
    for (const k of ['lIns', 'tIns', 'rIns', 'bIns']) if (attr(b, k) != null) out[k] = pt(attr(b, k));
    if (attr(b, 'wrap')) out.wrap = attr(b, 'wrap') !== 'none';
    if (attr(b, 'anchor')) out.anchor = attr(b, 'anchor');
    if (attr(b, 'vert')) out.vert = attr(b, 'vert');
    const auto = kids(b).find(c => /^(normAutofit|noAutofit|spAutoFit)$/.test(c.localName));
    if (auto) {
      out.fontScale = auto.localName === 'normAutofit' ? num(attr(auto, 'fontScale'), 100000) / 100000 : 1;
      out.lnSpcReduction = auto.localName === 'normAutofit' ? num(attr(auto, 'lnSpcReduction'), 0) / 100000 : 0;
    }
  }
  return out;
}

/* ── shapes ────────────────────────────────────────────────── */
const nvOf = (el) => kids(el).find(c => c.localName.startsWith('nv'));
const isHidden = (el) => truthy(attr(kid(nvOf(el), 'cNvPr'), 'hidden'));

async function renderSp(el, part, ctx, tf, opts) {
  if (isHidden(el)) return;
  const ph = phOf(el);
  if (ph && part.kind !== 'slide') return;                 // layout/master placeholders are templates only
  const inh = inheritance(ph, part, ctx);
  const spPr = kid(el, 'spPr'), layPr = kid(inh.lay, 'spPr'), masPr = kid(inh.mas, 'spPr');
  const xfrmEl = kid(spPr, 'xfrm') || kid(layPr, 'xfrm') || kid(masPr, 'xfrm');
  if (!xfrmEl) return;
  const b = readXfrm(xfrmEl);
  const { m, w, h } = shapeMatrix(tf, b);
  const geomSrc = [spPr, layPr, masPr].find(s => kid(s, 'prstGeom') || kid(s, 'custGeom')) || null;
  const geo = shapeGeometry(geomSrc, w, h);
  const style = kid(el, 'style') || kid(inh.lay, 'style') || kid(inh.mas, 'style');

  let fill = null;
  for (const [pr, owner] of [[spPr, part], [layPr, ctx.layout], [masPr, ctx.master]]) {
    const f = fillElement(pr);
    if (f) { fill = readFill(f, ctx, owner); break; }
  }
  if (!fill && truthy(attr(el, 'useBgFill'))) fill = ctx.bgFill;
  if (!fill && style) fill = styleFill(style, ctx);
  if (fill?.type === 'group') fill = opts.groupFill || null;
  const line = readLine([kid(masPr, 'ln'), kid(layPr, 'ln'), kid(spPr, 'ln')], style, ctx);

  await ctx.painter.fill(m, geo.paths, fill, w, h);
  ctx.painter.stroke(m, geo.paths, line);

  const txBody = kid(el, 'txBody');
  if (!txBody) return;
  // text box: the shape's text rectangle, or dsp:txXfrm for SmartArt drawings
  let tm, rect;
  const txXfrm = kid(el, 'txXfrm');
  if (txXfrm) {
    const tb = readXfrm(txXfrm);
    const s = shapeMatrix(tf, tb, { flips: false });
    tm = s.m; rect = [0, 0, s.w, s.h];
  } else {
    tm = shapeMatrix(tf, b, { flips: false }).m;
    rect = geo.rect;
    // text isn't mirrored: flipV turns the text frame 180°, so the rectangle mirrors when exactly one flip applies
    if (b.flipH !== b.flipV) rect = [w - rect[2], rect[1], w - rect[0], rect[3]];
  }
  const bp = bodyProps([kid(kid(inh.mas, 'txBody'), 'bodyPr'), kid(kid(inh.lay, 'txBody'), 'bodyPr'), kid(txBody, 'bodyPr')]);
  let box = { x: rect[0] + bp.lIns, y: rect[1] + bp.tIns, w: Math.max(1, rect[2] - rect[0] - bp.lIns - bp.rIns), h: Math.max(0, rect[3] - rect[1] - bp.tIns - bp.bIns) };
  if (/^(vert|eaVert|wordArtVert|mongolianVert|vert270|wordArtVertRtl)$/.test(bp.vert)) {
    const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
    tm = mul(mul(tm, translate(cx, cy)), rotate(bp.vert === 'vert270' ? 270 : 90));
    box = { x: -box.h / 2, y: -box.w / 2, w: box.h, h: box.w };
  }

  const fontRef = kid(style, 'fontRef');
  const refColor = fontRef ? firstColor(fontRef, ctx.scheme) : null;
  const refFont = fontRef ? (attr(fontRef, 'idx') === 'major' ? '+mj-lt' : '+mn-lt') : null;
  const cls = ph ? styleClass(inh.type) : null;
  const layers = [
    { list: ctx.deck.defaultTextStyle },
    cls ? { list: ctx.master.txStyles[cls] } : null,
    { list: kid(kid(inh.mas, 'txBody'), 'lstStyle') },
    { list: kid(kid(inh.lay, 'txBody'), 'lstStyle') },
    fontRef ? { run: { ...(refColor ? { fill: { type: 'solid', hex: refColor.hex, alpha: refColor.alpha } } : {}), font: refFont } } : null,
    { list: kid(txBody, 'lstStyle') },
  ];
  await drawTextBody(ctx, txBody, layers, part, tm, box, bp);
}

async function renderPic(el, part, ctx, tf, frameXfrm) {
  if (isHidden(el)) return;
  const ph = phOf(el);
  if (ph && part.kind !== 'slide') return;
  const inh = inheritance(ph, part, ctx);
  const spPr = kid(el, 'spPr');
  const xfrmEl = kid(spPr, 'xfrm') || frameXfrm || kid(kid(inh.lay, 'spPr'), 'xfrm') || kid(kid(inh.mas, 'spPr'), 'xfrm');
  if (!xfrmEl) return;
  const b = readXfrm(xfrmEl);
  const { m, w, h } = shapeMatrix(tf, b);
  const geo = shapeGeometry(kid(spPr, 'prstGeom') || kid(spPr, 'custGeom') ? spPr : null, w, h);
  const blipFill = kid(el, 'blipFill');
  const fill = readFill(blipFill, ctx, part);
  if (fill?.rid) {
    const img = await ctx.deck.image(part, fill.rid);
    if (img) {
      const shape = geo.paths.filter(p => p.cmds.length).flatMap(p => pathOps(p.cmds));
      ctx.painter.ops(PL.pushGraphicsState(), cm(m), ...shape, PL.clip(), PL.endPath());
      const s = fill.stretch || { l: 0, t: 0, r: 0, b: 0 };
      ctx.painter.drawImage(img, { x: w * s.l, y: h * s.t, w: w * (1 - s.l - s.r), h: h * (1 - s.t - s.b) }, fill.crop, fill.alpha);
      ctx.painter.ops(PL.popGraphicsState());
    }
  }
  ctx.painter.stroke(m, geo.paths, readLine([kid(spPr, 'ln')], kid(el, 'style'), ctx));
}

async function renderGroup(el, part, ctx, tf, opts) {
  if (isHidden(el)) return;
  const gsp = kid(el, 'grpSpPr');
  const xfrm = kid(gsp, 'xfrm');
  let child = tf;
  if (xfrm) {
    const b = readXfrm(xfrm);
    const chOff = kid(xfrm, 'chOff'), chExt = kid(xfrm, 'chExt');
    const cx0 = pt(attr(chOff, 'x')), cy0 = pt(attr(chOff, 'y'));
    const cw = pt(attr(chExt, 'cx')), chh = pt(attr(chExt, 'cy'));
    const sx = cw ? b.w / cw : 1, sy = chh ? b.h / chh : 1;
    const [gx, gy, gw, gh] = tf.map(b.x, b.y, b.w, b.h);
    let R = translate(gx + gw / 2, gy + gh / 2);
    if (b.rot) R = mul(R, rotate(b.rot));
    if (b.flipH || b.flipV) R = mul(R, scale(b.flipH ? -1 : 1, b.flipV ? -1 : 1));
    R = mul(R, translate(-(gx + gw / 2), -(gy + gh / 2)));
    child = {
      M: mul(tf.M, R),
      map: (x, y, w, h) => tf.map(b.x + (x - cx0) * sx, b.y + (y - cy0) * sy, w * sx, h * sy),
    };
  }
  const f = fillElement(gsp);
  const groupFill = f ? readFill(f, ctx, part) : opts.groupFill;
  await renderTree(el, part, ctx, child, { ...opts, groupFill: groupFill?.type === 'group' ? opts.groupFill : groupFill });
}

async function renderFrame(el, part, ctx, tf, opts) {
  if (isHidden(el)) return;
  const ph = phOf(el);
  if (ph && part.kind !== 'slide') return;
  const gd = kidPath(el, 'graphic', 'graphicData');
  const uri = attr(gd, 'uri') || '';
  const xfrm = kid(el, 'xfrm');
  if (kid(gd, 'tbl')) return renderTable(el, kid(gd, 'tbl'), part, ctx, tf);
  if (/chart/i.test(uri)) { ctx.deck.notes.add('Charts can’t be drawn here and were left blank.'); return; }
  if (/diagram/i.test(uri)) return renderDiagram(el, gd, part, ctx, tf, opts);
  // OLE objects carry a preview picture
  const pic = desc(gd, 'pic')[0];
  if (pic) return renderPic(pic, part, ctx, tf, xfrm);
}

async function renderDiagram(frame, gd, part, ctx, tf, opts) {
  const relIds = kid(gd, 'relIds');
  const dataPath = part.rels[relAttr(relIds, 'dm')]?.target;
  let drawingPath = null;
  if (dataPath) {
    const data = await readXml(ctx.deck.zip, dataPath);
    const ext = desc(data, 'dataModelExt')[0];
    drawingPath = part.rels[attr(ext, 'relId')]?.target || null;
  }
  if (!drawingPath) {
    const drawings = Object.values(part.rels).filter(r => r.type === 'diagramDrawing');
    if (drawings.length === 1) drawingPath = drawings[0].target;
  }
  const drawing = drawingPath && await loadPart(ctx.deck, drawingPath);
  const tree = drawing && desc(drawing.root, 'spTree')[0];
  if (!tree) { ctx.deck.notes.add('Some SmartArt graphics have no saved drawing and were left blank.'); return; }
  drawing.kind = 'drawing';
  const b = readXfrm(kid(frame, 'xfrm'));
  const child = { M: tf.M, map: (x, y, w, h) => tf.map(b.x + x, b.y + y, w, h) };
  await renderTree(tree, drawing, ctx, child, opts);
}

/* ── tables ────────────────────────────────────────────────── */
const DRAWINGML = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const solid = (clr) => `<a:fill><a:solidFill>${clr}</a:solidFill></a:fill>`;
const border = (side, w, clr) => `<a:${side}><a:ln w="${w}"><a:solidFill>${clr}</a:solidFill></a:ln></a:${side}>`;
const FALLBACK_TABLE_STYLE = `<a:tblStyle xmlns:a="${DRAWINGML}">
  <a:wholeTbl><a:tcTxStyle><a:schemeClr val="dk1"/></a:tcTxStyle><a:tcStyle><a:tcBdr>${['left', 'right', 'top', 'bottom', 'insideH', 'insideV'].map(s => border(s, 12700, '<a:schemeClr val="lt1"/>')).join('')}</a:tcBdr>${solid('<a:schemeClr val="accent1"><a:tint val="20000"/></a:schemeClr>')}</a:tcStyle></a:wholeTbl>
  <a:band1H><a:tcStyle>${solid('<a:schemeClr val="accent1"><a:tint val="40000"/></a:schemeClr>')}</a:tcStyle></a:band1H>
  <a:band1V><a:tcStyle>${solid('<a:schemeClr val="accent1"><a:tint val="40000"/></a:schemeClr>')}</a:tcStyle></a:band1V>
  <a:lastCol><a:tcTxStyle b="on"><a:schemeClr val="lt1"/></a:tcTxStyle><a:tcStyle>${solid('<a:schemeClr val="accent1"/>')}</a:tcStyle></a:lastCol>
  <a:firstCol><a:tcTxStyle b="on"><a:schemeClr val="lt1"/></a:tcTxStyle><a:tcStyle>${solid('<a:schemeClr val="accent1"/>')}</a:tcStyle></a:firstCol>
  <a:lastRow><a:tcTxStyle b="on"><a:schemeClr val="lt1"/></a:tcTxStyle><a:tcStyle><a:tcBdr>${border('top', 38100, '<a:schemeClr val="lt1"/>')}</a:tcBdr>${solid('<a:schemeClr val="accent1"/>')}</a:tcStyle></a:lastRow>
  <a:firstRow><a:tcTxStyle b="on"><a:schemeClr val="lt1"/></a:tcTxStyle><a:tcStyle><a:tcBdr>${border('bottom', 38100, '<a:schemeClr val="lt1"/>')}</a:tcBdr>${solid('<a:schemeClr val="accent1"/>')}</a:tcStyle></a:firstRow>
</a:tblStyle>`;

function tableStyleParts(ctx, tblPr) {
  const id = kid(tblPr, 'tableStyleId')?.textContent?.trim();
  let styleEl = kid(tblPr, 'tableStyle');
  if (!styleEl && id) styleEl = kids(ctx.deck.tableStyles?.documentElement, 'tblStyle').find(s => attr(s, 'styleId') === id) || null;
  if (!styleEl && id) styleEl = new DOMParser().parseFromString(FALLBACK_TABLE_STYLE, 'application/xml').documentElement;
  const parts = {};
  for (const el of kids(styleEl)) {
    const tcStyle = kid(el, 'tcStyle'), tx = kid(el, 'tcTxStyle');
    const fillBox = kid(tcStyle, 'fill');
    const part = {
      fill: fillBox ? readFill(fillElement(fillBox), ctx, null) : kid(tcStyle, 'fillRef') ? styleFill(tcStyle, ctx) : null,
      borders: {},
      text: null,
    };
    for (const side of kids(kid(tcStyle, 'tcBdr'))) {
      const ln = kid(side, 'ln');
      part.borders[side.localName] = ln || kid(side, 'lnRef') ? readLine([ln], side, ctx) || 'none' : undefined;
    }
    if (tx) {
      const color = firstColor(tx, ctx.scheme) || firstColor(kid(tx, 'fontRef'), ctx.scheme);
      part.text = {};
      if (attr(tx, 'b')) part.text.bold = attr(tx, 'b') === 'on';
      if (attr(tx, 'i')) part.text.italic = attr(tx, 'i') === 'on';
      if (color) part.text.fill = { type: 'solid', hex: color.hex, alpha: color.alpha };
    }
    parts[el.localName] = part;
  }
  return parts;
}

async function renderTable(frame, tbl, part, ctx, tf) {
  const b = readXfrm(kid(frame, 'xfrm'));
  const cols = kids(kid(tbl, 'tblGrid'), 'gridCol').map(c => pt(attr(c, 'w')));
  const nCols = cols.length;
  if (!nCols) return;
  const tblPr = kid(tbl, 'tblPr');
  const flag = (k) => truthy(attr(tblPr, k));
  const parts = tableStyleParts(ctx, tblPr);
  const trs = kids(tbl, 'tr');
  const nRows = trs.length;
  const colX = cols.reduce((acc, w, i) => (acc.push(acc[i] + w), acc), [0]);

  const cells = [];
  trs.forEach((tr, r) => {
    let c = 0;
    for (const tc of kids(tr, 'tc')) {
      if (c >= nCols) break;
      const merged = truthy(attr(tc, 'hMerge')) || truthy(attr(tc, 'vMerge'));
      const span = Math.max(1, num(attr(tc, 'gridSpan'), 1)), rowSpan = Math.max(1, num(attr(tc, 'rowSpan'), 1));
      if (!merged) cells.push({ tc, r, c, span: Math.min(span, nCols - c), rowSpan: Math.min(rowSpan, nRows - r) });
      c += 1;
    }
  });

  const applicable = (r, c, span, rowSpan) => {
    const list = [['wholeTbl', 'table']];
    const bandRow = r - (flag('firstRow') ? 1 : 0), bandCol = c - (flag('firstCol') ? 1 : 0);
    if (flag('bandCol') && bandCol >= 0) list.push([bandCol % 2 ? 'band2V' : 'band1V', 'col']);
    if (flag('bandRow') && bandRow >= 0 && !(flag('lastRow') && r + rowSpan === nRows)) list.push([bandRow % 2 ? 'band2H' : 'band1H', 'row']);
    if (flag('lastCol') && c + span === nCols) list.push(['lastCol', 'col']);
    if (flag('firstCol') && c === 0) list.push(['firstCol', 'col']);
    if (flag('lastRow') && r + rowSpan === nRows) list.push(['lastRow', 'row']);
    if (flag('firstRow') && r === 0) list.push(['firstRow', 'row']);
    return list.filter(([k]) => parts[k]).map(([k, region]) => ({ part: parts[k], region }));
  };

  // pass 1: text layout → row heights
  const rowH = trs.map(tr => pt(attr(tr, 'h')));
  for (const cell of cells) {
    const tcPr = kid(cell.tc, 'tcPr');
    cell.mar = {
      l: attr(tcPr, 'marL') != null ? pt(attr(tcPr, 'marL')) : 7.2, r: attr(tcPr, 'marR') != null ? pt(attr(tcPr, 'marR')) : 7.2,
      t: attr(tcPr, 'marT') != null ? pt(attr(tcPr, 'marT')) : 3.6, b: attr(tcPr, 'marB') != null ? pt(attr(tcPr, 'marB')) : 3.6,
    };
    cell.styles = applicable(cell.r, cell.c, cell.span, cell.rowSpan);
    const textLayer = Object.assign({}, ...cell.styles.map(s => s.part.text || {}));
    cell.layers = [{ list: ctx.deck.defaultTextStyle }, Object.keys(textLayer).length ? { run: textLayer } : null];
    const txBody = kid(cell.tc, 'txBody');
    cell.width = colX[cell.c + cell.span] - colX[cell.c];
    cell.textH = 0;
    if (txBody) {
      const paras = buildParagraphs(txBody, cell.layers, ctx, part, 1);
      if (paras.some(p => p.hasText)) {
        await tokenize(paras, ctx);
        cell.textH = layoutParagraphs(paras, Math.max(1, cell.width - cell.mar.l - cell.mar.r), { wrap: true, reduction: 0 }).height;
      }
    }
    if (cell.rowSpan === 1) rowH[cell.r] = Math.max(rowH[cell.r], cell.textH + cell.mar.t + cell.mar.b);
  }
  for (const cell of cells.filter(x => x.rowSpan > 1)) {
    const have = rowH.slice(cell.r, cell.r + cell.rowSpan).reduce((a, v) => a + v, 0);
    const need = cell.textH + cell.mar.t + cell.mar.b;
    if (need > have) rowH[cell.r + cell.rowSpan - 1] += need - have;
  }
  const rowY = rowH.reduce((acc, h, i) => (acc.push(acc[i] + h), acc), [0]);
  const { m } = shapeMatrix(tf, { ...b, w: colX[nCols], h: rowY[nRows] });
  const painter = ctx.painter;

  // pass 2: fills, text, then borders on top
  for (const cell of cells) {
    const x = colX[cell.c], y = rowY[cell.r], w = cell.width, h = rowY[cell.r + cell.rowSpan] - y;
    const tcPr = kid(cell.tc, 'tcPr');
    let fill = readFill(fillElement(tcPr), ctx, part);
    if (!fill) for (const s of cell.styles) if (s.part.fill) fill = s.part.fill;
    if (fill && fill.type !== 'none') {
      const rect = presetGeometry('rect', w, h, null).paths;
      await painter.fill(mul(m, translate(x, y)), rect, fill, w, h);
    }
    cell.box = { x, y, w, h };
  }
  for (const cell of cells) {
    const txBody = kid(cell.tc, 'txBody');
    if (!txBody || !cell.textH) continue;
    const tcPr = kid(cell.tc, 'tcPr');
    const { x, y, w, h } = cell.box;
    await drawTextBody(ctx, txBody, cell.layers, part, m,
      { x: x + cell.mar.l, y: y + cell.mar.t, w: Math.max(1, w - cell.mar.l - cell.mar.r), h: Math.max(0, h - cell.mar.t - cell.mar.b) },
      { wrap: true, anchor: attr(tcPr, 'anchor') || 't', fontScale: 1, lnSpcReduction: 0 });
  }
  const SIDES = { left: 'lnL', right: 'lnR', top: 'lnT', bottom: 'lnB' };
  for (const cell of cells) {
    const tcPr = kid(cell.tc, 'tcPr');
    const { x, y, w, h } = cell.box;
    const lastCol = cell.c + cell.span === nCols, lastRow = cell.r + cell.rowSpan === nRows;
    for (const side of ['left', 'right', 'top', 'bottom']) {
      let line;
      const own = kid(tcPr, SIDES[side]);
      if (own) line = readLine([own], null, ctx);
      else {
        for (const { part: sp, region } of cell.styles) {
          let key = side;
          if (region === 'table' || region === 'row') {
            if (side === 'left' && cell.c > 0) key = 'insideV';
            if (side === 'right' && !lastCol) key = 'insideV';
          }
          if (region === 'table' || region === 'col') {
            if (side === 'top' && cell.r > 0) key = 'insideH';
            if (side === 'bottom' && !lastRow) key = 'insideH';
          }
          const v = sp.borders[key];
          if (v !== undefined) line = v === 'none' ? null : v;
        }
      }
      if (!line) continue;
      const seg = { left: [[x, y], [x, y + h]], right: [[x + w, y], [x + w, y + h]], top: [[x, y], [x + w, y]], bottom: [[x, y + h], [x + w, y + h]] }[side];
      painter.stroke(m, [{ cmds: [['M', ...seg[0]], ['L', ...seg[1]]], stroke: true, fill: false }], { ...line, head: null, tail: null });
    }
  }
}

async function renderTree(tree, part, ctx, tf, opts) {
  for (const el of kids(tree)) {
    switch (el.localName) {
      case 'sp': case 'cxnSp': await renderSp(el, part, ctx, tf, opts); break;
      case 'pic': await renderPic(el, part, ctx, tf); break;
      case 'grpSp': await renderGroup(el, part, ctx, tf, opts); break;
      case 'graphicFrame': await renderFrame(el, part, ctx, tf, opts); break;
      case 'AlternateContent': {
        const branch = [kid(el, 'Choice'), kid(el, 'Fallback')].find(x => x && kids(x).some(c => /^(sp|cxnSp|pic|grpSp|graphicFrame)$/.test(c.localName)));
        if (branch) await renderTree(branch, part, ctx, tf, opts);
        break;
      }
    }
  }
}

/* background: slide → layout → master */
function backgroundFill(ctx) {
  for (const p of [ctx.slide, ctx.layout, ctx.master]) {
    if (!p?.bg) continue;
    const bgPr = kid(p.bg, 'bgPr');
    if (bgPr) return readFill(fillElement(bgPr), ctx, p);
    const ref = kid(p.bg, 'bgRef');
    if (ref) {
      const idx = num(attr(ref, 'idx'));
      const ph = firstColor(ref, ctx.scheme)?.hex || null;
      if (!idx) return ph ? { type: 'solid', hex: ph, alpha: 1 } : null;
      const el = idx >= 1000 ? ctx.theme.bgFillStyles[idx - 1001] : ctx.theme.fillStyles[idx - 1];
      return readFill(el, ctx, null, ph) || (ph ? { type: 'solid', hex: ph, alpha: 1 } : null);
    }
  }
  return null;
}

/* ============================================================
   POWERPOINT → PDF
   ============================================================ */
export async function pptxToPdf(bytes, { onProgress = () => {}, signal } = {}) {
  if (!PL) throw new Error('The PDF engine didn’t load — refresh the page and try again');
  onProgress('Reading presentation…');
  const zip = await openZip(bytes);
  const rootRels = await readRels(zip, '');
  const presPath = Object.values(rootRels).find(r => r.type === 'officeDocument')?.target || 'ppt/presentation.xml';
  const pres = await readXml(zip, presPath);
  if (!pres || pres.documentElement.localName !== 'presentation') throw new Error("That doesn't look like a PowerPoint presentation");
  const presRels = await readRels(zip, presPath);
  const root = pres.documentElement;
  const sldSz = kid(root, 'sldSz');
  const W = pt(attr(sldSz, 'cx') ?? 9144000), H = pt(attr(sldSz, 'cy') ?? 6858000);
  const slidePaths = kids(kid(root, 'sldIdLst'), 'sldId').map(s => presRels[relAttr(s, 'id')]?.target).filter(Boolean);
  if (!slidePaths.length) throw new Error('That presentation has no slides');

  const fontkit = await loadLib('fontkit');
  const pdf = await PL.PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const core = await readXml(zip, relOfType(rootRels, 'core-properties')?.target);
  const title = desc(core, 'title')[0]?.textContent, author = desc(core, 'creator')[0]?.textContent;
  if (title) pdf.setTitle(title);
  if (author) pdf.setAuthor(author);
  pdf.setCreator('PDF Studio');
  pdf.setProducer('PDF Studio');

  const deck = {
    zip, pdf, fontkit, parts: new Map(), fonts: new Map(), images: new Map(), notes: new Set(), substituted: new Set(),
    defaultTextStyle: kid(root, 'defaultTextStyle'),
    tableStyles: await readXml(zip, relOfType(presRels, 'tableStyles')?.target),
  };
  deck.image = (part, rid) => {
    const rel = rid && part?.rels?.[rid];
    if (!rel || rel.external) return null;
    if (!deck.images.has(rel.target)) {
      deck.images.set(rel.target, (async () => {
        const file = zip.file(rel.target);
        if (!file) return null;
        const ext = rel.target.split('.').pop().toLowerCase();
        if (/^(emf|wmf|emz|wmz|pict?)$/.test(ext)) { deck.notes.add('Windows metafile pictures (EMF/WMF) can’t be drawn in a browser and were left out.'); return null; }
        const data = await file.async('uint8array');
        const mime = IMAGE_MIME[ext] || 'application/octet-stream';
        try {
          if (mime === 'image/png') return await pdf.embedPng(data);
          if (mime === 'image/jpeg') return await pdf.embedJpg(data);
        } catch { /* re-encode below */ }
        try {
          const canvas = await decodeAny(data, mime);
          const png = await canvasToBytes(canvas, 'image/png');
          canvas.width = canvas.height = 0;
          return await pdf.embedPng(png);
        } catch {
          deck.notes.add(`Some ${ext.toUpperCase()} pictures couldn’t be decoded and were left out.`);
          return null;
        }
      })());
    }
    return deck.images.get(rel.target);
  };

  let hidden = 0;
  for (const [i, path] of slidePaths.entries()) {
    onProgress(`Drawing slide ${i + 1} / ${slidePaths.length}…`);
    const slide = await loadSlide(deck, path);
    if (!slide) continue;
    if (slide.hidden) { hidden++; continue; }
    slide.kind = 'slide';
    const layout = slide.layout, master = slide.master;
    if (layout) layout.kind = 'layout';
    if (master) master.kind = 'master';
    const theme = master?.theme || parseTheme(null);
    const clrMap = { ...(master?.clrMap || {}), ...(layout?.clrMapOvr || {}), ...(slide.clrMapOvr || {}) };
    const page = pdf.addPage([W, H]);
    const ctx = {
      deck, page, slide, layout, master, theme, slideNo: i + 1, links: [],
      scheme: makeScheme(theme, clrMap),
      painter: new Painter(deck, pdf, page),
    };
    ctx.painter.ops(PL.pushGraphicsState(), PL.concatTransformationMatrix(1, 0, 0, -1, 0, H));
    ctx.painter.ops(PL.setFillingRgbColor(1, 1, 1), PL.rectangle(0, 0, W, H), PL.fill());
    ctx.bgFill = backgroundFill(ctx);
    await ctx.painter.fill(IDENTITY, presetGeometry('rect', W, H, null).paths, ctx.bgFill, W, H);
    if (slide.showMasterSp) {
      if (master && layout?.showMasterSp !== false) await renderTree(master.spTree, master, ctx, ROOT_TF, {});
      if (layout) await renderTree(layout.spTree, layout, ctx, ROOT_TF, {});
    }
    await renderTree(slide.spTree, slide, ctx, ROOT_TF, {});
    ctx.painter.ops(PL.popGraphicsState());

    for (const link of ctx.links) {
      const corners = [[link.x, link.y0], [link.x1, link.y0], [link.x, link.y1], [link.x1, link.y1]].map(([x, y]) => applyM(link.m, x, y));
      const xs = corners.map(c => c[0]), ys = corners.map(c => H - c[1]);
      const annot = pdf.context.register(pdf.context.obj({
        Type: 'Annot', Subtype: 'Link', Rect: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], Border: [0, 0, 0],
        A: { Type: 'Action', S: 'URI', URI: PL.PDFString.of(link.url) },
      }));
      page.node.addAnnot(annot);
    }
    await yieldToUi(signal);
  }

  if (!pdf.getPageCount()) throw new Error('Every slide in this presentation is hidden');
  if (hidden) deck.notes.add(`${hidden} hidden slide${hidden > 1 ? 's were' : ' was'} skipped, as PowerPoint does when exporting.`);
  if (deck.substituted.size) {
    const list = [...deck.substituted];
    deck.notes.add(`Fonts without a free equivalent were matched by style: ${list.slice(0, 4).join(', ')}${list.length > 4 ? '…' : ''}.`);
  }
  checkAbort(signal);
  onProgress('Writing PDF…');
  const out = await pdf.save();
  return { bytes: out, notes: [...deck.notes] };
}
