/* ============================================================
   PDF Studio — convert/geometry.js
   DrawingML shape outlines as plain paths, shared by the Word
   and PowerPoint converters:
   · preset shapes (roundRect, arrows, stars, callouts, brackets,
     flowchart symbols, connectors…) with their adjust handles
   · custom geometry (a:custGeom) including its guide formulas
   · arrowheads for line ends
   Paths are lists of absolute M / L / C / Z commands in points,
   origin at the shape's top-left, y pointing down.
   ============================================================ */

import { kids, kid, attr, num } from './shared.js';

const RAD = Math.PI / 180;
const ANGLE = 60000;            // DrawingML angles: 60000ths of a degree

class Path {
  constructor(fill = true, stroke = true) {
    this.cmds = []; this.fill = fill; this.stroke = stroke;
    this.x = this.y = this.sx = this.sy = 0;
  }
  M(x, y) { this.cmds.push(['M', x, y]); this.x = this.sx = x; this.y = this.sy = y; return this; }
  L(x, y) { this.cmds.push(['L', x, y]); this.x = x; this.y = y; return this; }
  C(x1, y1, x2, y2, x, y) { this.cmds.push(['C', x1, y1, x2, y2, x, y]); this.x = x; this.y = y; return this; }
  Q(x1, y1, x, y) {
    return this.C(this.x + (2 / 3) * (x1 - this.x), this.y + (2 / 3) * (y1 - this.y), x + (2 / 3) * (x1 - x), y + (2 / 3) * (y1 - y), x, y);
  }
  Z() { this.cmds.push(['Z']); this.x = this.sx; this.y = this.sy; return this; }
  poly(pts, close = true) {
    pts.forEach(([x, y], i) => (i ? this.L(x, y) : this.M(x, y)));
    return close ? this.Z() : this;
  }
  /* DrawingML arcTo: continue from the current point along an ellipse (radii wR/hR),
     starting at visual angle `st` and sweeping `sw` degrees clockwise */
  arc(wR, hR, st, sw) {
    if (!(wR > 0) || !(hR > 0) || !sw) return this;
    const t1 = paramAngle(wR, hR, st);
    let t2 = paramAngle(wR, hR, st + sw);
    if (Math.abs(sw) >= 360) t2 = t1 + Math.sign(sw) * 2 * Math.PI;
    else if (sw > 0) { while (t2 <= t1) t2 += 2 * Math.PI; }
    else { while (t2 >= t1) t2 -= 2 * Math.PI; }
    const cx = this.x - wR * Math.cos(t1), cy = this.y - hR * Math.sin(t1);
    const n = Math.max(1, Math.ceil(Math.abs(t2 - t1) / (Math.PI / 2) - 1e-9));
    const dt = (t2 - t1) / n, k = (4 / 3) * Math.tan(dt / 4);
    let a = t1;
    for (let i = 0; i < n; i++) {
      const b = a + dt;
      const x0 = cx + wR * Math.cos(a), y0 = cy + hR * Math.sin(a);
      const x3 = cx + wR * Math.cos(b), y3 = cy + hR * Math.sin(b);
      this.C(x0 - k * wR * Math.sin(a), y0 + k * hR * Math.cos(a), x3 + k * wR * Math.sin(b), y3 - k * hR * Math.cos(b), x3, y3);
      a = b;
    }
    return this;
  }
  ellipse(cx, cy, rx, ry, reverse = false) {
    this.M(cx + rx, cy);
    return this.arc(rx, ry, 0, reverse ? -360 : 360).Z();
  }
  rect(x, y, w, h, reverse = false) {
    return this.poly(reverse ? [[x, y], [x, y + h], [x + w, y + h], [x + w, y]] : [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]);
  }
}
/* the ellipse's parametric angle for a visual angle (both in the y-down frame) */
function paramAngle(wR, hR, deg) {
  const a = deg * RAD;
  return Math.atan2(wR * Math.sin(a), hR * Math.cos(a));
}
function ellipsePoint(cx, cy, rx, ry, deg) {
  const t = paramAngle(rx, ry, deg);
  return [cx + rx * Math.cos(t), cy + ry * Math.sin(t)];
}

/* rectangle with per-corner treatment: [kind, size] for tl, tr, br, bl (kind: 'round' | 'snip' | 'plaque') */
function cornerRect(p, w, h, spec) {
  const s = spec.map(([k, v]) => [k, Math.max(0, Math.min(v, w / 2, h / 2))]);
  const [tl, tr, br, bl] = s;
  p.M(tl[1], 0).L(w - tr[1], 0);
  corner(p, tr, 270, w, tr[1]);
  p.L(w, h - br[1]);
  corner(p, br, 0, w - br[1], h);
  p.L(bl[1], h);
  corner(p, bl, 90, 0, h - bl[1]);
  p.L(0, tl[1]);
  corner(p, tl, 180, tl[1], 0);
  return p.Z();
}
function corner(p, [kind, r], st, x, y) {
  if (!r) return;
  if (kind === 'round') p.arc(r, r, st, 90);
  else if (kind === 'plaque') p.arc(r, r, (st + 270) % 360, -90);
  else p.L(x, y);
}

const regular = (n, w, h, startDeg) => Array.from({ length: n }, (_, i) => {
  const a = (startDeg + (360 * i) / n) * RAD;
  return [w / 2 + (w / 2) * Math.cos(a), h / 2 + (h / 2) * Math.sin(a)];
});
const star = (n, ratio, w, h) => Array.from({ length: 2 * n }, (_, i) => {
  const a = (-90 + (180 * i) / n) * RAD, r = i % 2 ? ratio : 1;
  return [w / 2 + (w / 2) * r * Math.cos(a), h / 2 + (h / 2) * r * Math.sin(a)];
});

const LIGHTNING = [[8458, 0], [0, 3923], [7564, 8416], [4993, 9720], [12197, 13904], [9987, 14934], [21600, 21600], [14768, 12911], [16558, 12016], [11030, 6840], [12831, 6120]];

const CALLOUT_LINES = {
  1: [18750, -8333, 112500, -38333],
  2: [18750, -8333, 18750, -16667, 112500, -46667],
  3: [18750, -8333, 18750, -16667, 100000, -16667, 112963, -8333],
};

/* a callout body (optionally rounded) with its pointer toward (tx, ty) */
function wedgeRect(p, w, h, tx, ty, r) {
  const dx = (tx - w / 2) / w, dy = (ty - h / 2) / h;
  const inside = tx >= 0 && tx <= w && ty >= 0 && ty <= h;
  const side = inside ? null : Math.abs(dy) * w >= Math.abs(dx) * h ? (dy > 0 ? 'b' : 't') : (dx > 0 ? 'r' : 'l');
  const along = (len, pos) => (pos < 0 ? [len * (2 / 12), len * (5 / 12)] : [len * (7 / 12), len * (10 / 12)]);
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  p.M(r, 0);
  if (side === 't') { const [a, b] = along(w, dx); p.L(a, 0).L(tx, ty).L(b, 0); }
  p.L(w - r, 0); if (r) p.arc(r, r, 270, 90);
  if (side === 'r') { const [a, b] = along(h, dy); p.L(w, a).L(tx, ty).L(w, b); }
  p.L(w, h - r); if (r) p.arc(r, r, 0, 90);
  if (side === 'b') { const [a, b] = along(w, dx); p.L(b, h).L(tx, ty).L(a, h); }
  p.L(r, h); if (r) p.arc(r, r, 90, 90);
  if (side === 'l') { const [a, b] = along(h, dy); p.L(0, b).L(tx, ty).L(0, a); }
  p.L(0, r); if (r) p.arc(r, r, 180, 90);
  return p.Z();
}

function mirrorX(paths, w) {
  for (const p of paths) {
    p.cmds = p.cmds.map(c => (c[0] === 'Z' ? c : [c[0], ...c.slice(1).map((v, i) => (i % 2 ? v : w - v))]));
  }
  return paths;
}
function mirrorY(paths, h) {
  for (const p of paths) {
    p.cmds = p.cmds.map(c => (c[0] === 'Z' ? c : [c[0], ...c.slice(1).map((v, i) => (i % 2 ? h - v : v))]));
  }
  return paths;
}

/* ── preset shapes ─────────────────────────────────────────────
   Each builder gets { w, h, ss, adj(name, default), P(fill, stroke) }
   and may return { rect: [l, t, r, b] } for its text area. */
const PRESETS = {
  rect: ({ w, h, P }) => { P().rect(0, 0, w, h); },
  roundRect: ({ w, h, ss, adj, P }) => {
    const r = (ss * clampAdj(adj('adj', 16667), 0, 50000)) / 100000;
    cornerRect(P(), w, h, [['round', r], ['round', r], ['round', r], ['round', r]]);
    const i = r * 0.29289;
    return { rect: [i, i, w - i, h - i] };
  },
  round1Rect: ({ w, h, ss, adj, P }) => { cornerRect(P(), w, h, [['round', 0], ['round', (ss * adj('adj', 16667)) / 100000], ['round', 0], ['round', 0]]); },
  round2SameRect: ({ w, h, ss, adj, P }) => {
    const a = (ss * adj('adj1', 16667)) / 100000, b = (ss * adj('adj2', 0)) / 100000;
    cornerRect(P(), w, h, [['round', a], ['round', a], ['round', b], ['round', b]]);
  },
  round2DiagRect: ({ w, h, ss, adj, P }) => {
    const a = (ss * adj('adj1', 16667)) / 100000, b = (ss * adj('adj2', 0)) / 100000;
    cornerRect(P(), w, h, [['round', a], ['round', b], ['round', a], ['round', b]]);
  },
  snip1Rect: ({ w, h, ss, adj, P }) => { cornerRect(P(), w, h, [['snip', 0], ['snip', (ss * adj('adj', 16667)) / 100000], ['snip', 0], ['snip', 0]]); },
  snip2SameRect: ({ w, h, ss, adj, P }) => {
    const a = (ss * adj('adj1', 16667)) / 100000, b = (ss * adj('adj2', 0)) / 100000;
    cornerRect(P(), w, h, [['snip', a], ['snip', a], ['snip', b], ['snip', b]]);
  },
  snip2DiagRect: ({ w, h, ss, adj, P }) => {
    const a = (ss * adj('adj1', 0)) / 100000, b = (ss * adj('adj2', 16667)) / 100000;
    cornerRect(P(), w, h, [['snip', a], ['snip', b], ['snip', a], ['snip', b]]);
  },
  snipRoundRect: ({ w, h, ss, adj, P }) => {
    cornerRect(P(), w, h, [['round', (ss * adj('adj1', 16667)) / 100000], ['snip', (ss * adj('adj2', 16667)) / 100000], ['snip', 0], ['snip', 0]]);
  },
  plaque: ({ w, h, ss, adj, P }) => {
    const r = (ss * adj('adj', 16667)) / 100000;
    cornerRect(P(), w, h, [['plaque', r], ['plaque', r], ['plaque', r], ['plaque', r]]);
  },
  flowChartAlternateProcess: ({ w, h, ss, P }) => { const r = ss / 6; cornerRect(P(), w, h, [['round', r], ['round', r], ['round', r], ['round', r]]); },
  flowChartTerminator: ({ w, h, P }) => {
    const rx = (w * 3475) / 21600, ry = h / 2;
    P().M(rx, 0).L(w - rx, 0).arc(rx, ry, 270, 180).L(rx, h).arc(rx, ry, 90, 180).Z();
  },
  ellipse: ({ w, h, P }) => { P().ellipse(w / 2, h / 2, w / 2, h / 2); return { rect: inscribed(w, h) }; },
  triangle: ({ w, h, adj, P }) => {
    const x = (w * clampAdj(adj('adj', 50000), 0, 100000)) / 100000;
    P().poly([[x, 0], [w, h], [0, h]]);
    return { rect: [x / 2, h / 2, x / 2 + w / 2, h] };
  },
  rtTriangle: ({ w, h, P }) => { P().poly([[0, 0], [w, h], [0, h]]); return { rect: [w / 12, (7 * h) / 12, (7 * w) / 12, (11 * h) / 12] }; },
  flowChartMerge: ({ w, h, P }) => { P().poly([[0, 0], [w, 0], [w / 2, h]]); },
  diamond: ({ w, h, P }) => { P().poly([[w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]]); return { rect: [w / 4, h / 4, (3 * w) / 4, (3 * h) / 4] }; },
  parallelogram: ({ w, h, ss, adj, P }) => {
    const x = (ss * clampAdj(adj('adj', 25000), 0, (100000 * w) / ss)) / 100000;
    P().poly([[x, 0], [w, 0], [w - x, h], [0, h]]);
  },
  flowChartInputOutput: ({ w, h, P }) => { P().poly([[w / 5, 0], [w, 0], [(4 * w) / 5, h], [0, h]]); },
  trapezoid: ({ w, h, ss, adj, P }) => {
    const x = (ss * clampAdj(adj('adj', 25000), 0, (50000 * w) / ss)) / 100000;
    P().poly([[0, h], [x, 0], [w - x, 0], [w, h]]);
  },
  flowChartManualOperation: ({ w, h, P }) => { P().poly([[0, 0], [w, 0], [(4 * w) / 5, h], [w / 5, h]]); },
  flowChartManualInput: ({ w, h, P }) => { P().poly([[0, h / 5], [w, 0], [w, h], [0, h]]); },
  pentagon: ({ w, h, P }) => { P().poly([[0.5, 0], [1, 0.382], [0.809, 1], [0.191, 1], [0, 0.382]].map(([x, y]) => [x * w, y * h])); },
  hexagon: ({ w, h, ss, adj, P }) => {
    const x = (ss * clampAdj(adj('adj', 25000), 0, (50000 * w) / ss)) / 100000;
    P().poly([[0, h / 2], [x, 0], [w - x, 0], [w, h / 2], [w - x, h], [x, h]]);
    return { rect: [x / 2, h / 4, w - x / 2, (3 * h) / 4] };
  },
  flowChartPreparation: ({ w, h, P }) => { P().poly([[0, h / 2], [w / 5, 0], [(4 * w) / 5, 0], [w, h / 2], [(4 * w) / 5, h], [w / 5, h]]); },
  heptagon: ({ w, h, P }) => { P().poly(regular(7, w, h, -90)); },
  octagon: ({ w, h, ss, adj, P }) => {
    const x = (ss * clampAdj(adj('adj', 29289), 0, 50000)) / 100000;
    P().poly([[x, 0], [w - x, 0], [w, x], [w, h - x], [w - x, h], [x, h], [0, h - x], [0, x]]);
    return { rect: [x / 2, x / 2, w - x / 2, h - x / 2] };
  },
  decagon: ({ w, h, P }) => { P().poly(regular(10, w, h, 0)); },
  dodecagon: ({ w, h, P }) => { P().poly(regular(12, w, h, 15)); },
  homePlate: ({ w, h, ss, adj, P }) => {
    const x = w - (ss * clampAdj(adj('adj', 50000), 0, (100000 * w) / ss)) / 100000;
    P().poly([[0, 0], [x, 0], [w, h / 2], [x, h], [0, h]]);
    return { rect: [0, 0, (x + w) / 2, h] };
  },
  chevron: ({ w, h, ss, adj, P }) => {
    const x = (ss * clampAdj(adj('adj', 50000), 0, (100000 * w) / ss)) / 100000;
    P().poly([[0, 0], [w - x, 0], [w, h / 2], [w - x, h], [0, h], [x, h / 2]]);
    return { rect: [x, 0, w - x, h] };
  },
  rightArrow: ({ w, h, ss, adj, P }) => {
    const dy = (h * clampAdj(adj('adj1', 50000), 0, 100000)) / 200000;
    const x = w - (ss * clampAdj(adj('adj2', 50000), 0, (100000 * w) / ss)) / 100000;
    P().poly([[0, h / 2 - dy], [x, h / 2 - dy], [x, 0], [w, h / 2], [x, h], [x, h / 2 + dy], [0, h / 2 + dy]]);
    return { rect: [0, h / 2 - dy, x + ((w - x) * dy) / (h / 2 || 1), h / 2 + dy] };
  },
  leftArrow: (g) => mirrorPreset('rightArrow', g, 'x'),
  downArrow: ({ w, h, ss, adj, P }) => {
    const dx = (w * clampAdj(adj('adj1', 50000), 0, 100000)) / 200000;
    const y = h - (ss * clampAdj(adj('adj2', 50000), 0, (100000 * h) / ss)) / 100000;
    P().poly([[w / 2 - dx, 0], [w / 2 + dx, 0], [w / 2 + dx, y], [w, y], [w / 2, h], [0, y], [w / 2 - dx, y]]);
  },
  upArrow: (g) => mirrorPreset('downArrow', g, 'y'),
  leftRightArrow: ({ w, h, ss, adj, P }) => {
    const dy = (h * clampAdj(adj('adj1', 50000), 0, 100000)) / 200000;
    const dx = (ss * clampAdj(adj('adj2', 50000), 0, (50000 * w) / ss)) / 100000;
    P().poly([[0, h / 2], [dx, 0], [dx, h / 2 - dy], [w - dx, h / 2 - dy], [w - dx, 0], [w, h / 2], [w - dx, h], [w - dx, h / 2 + dy], [dx, h / 2 + dy], [dx, h]]);
  },
  upDownArrow: ({ w, h, ss, adj, P }) => {
    const dx = (w * clampAdj(adj('adj1', 50000), 0, 100000)) / 200000;
    const dy = (ss * clampAdj(adj('adj2', 50000), 0, (50000 * h) / ss)) / 100000;
    P().poly([[w / 2, 0], [w, dy], [w / 2 + dx, dy], [w / 2 + dx, h - dy], [w, h - dy], [w / 2, h], [0, h - dy], [w / 2 - dx, h - dy], [w / 2 - dx, dy], [0, dy]]);
  },
  notchedRightArrow: ({ w, h, ss, adj, P }) => {
    const dy = (h * clampAdj(adj('adj1', 50000), 0, 100000)) / 200000;
    const hl = (ss * clampAdj(adj('adj2', 50000), 0, (100000 * w) / ss)) / 100000, x = w - hl;
    const notch = (dy * hl) / (h / 2 || 1);
    P().poly([[0, h / 2 - dy], [x, h / 2 - dy], [x, 0], [w, h / 2], [x, h], [x, h / 2 + dy], [0, h / 2 + dy], [notch, h / 2]]);
  },
  quadArrow: ({ w, h, ss, adj, P }) => {
    const t = (ss * adj('adj1', 22500)) / 200000, hw = (ss * adj('adj2', 22500)) / 100000, hl = (ss * adj('adj3', 22500)) / 100000;
    const cx = w / 2, cy = h / 2;
    P().poly([
      [cx, 0], [cx + hw, hl], [cx + t, hl], [cx + t, cy - t], [w - hl, cy - t], [w - hl, cy - hw], [w, cy], [w - hl, cy + hw], [w - hl, cy + t],
      [cx + t, cy + t], [cx + t, h - hl], [cx + hw, h - hl], [cx, h], [cx - hw, h - hl], [cx - t, h - hl], [cx - t, cy + t], [hl, cy + t],
      [hl, cy + hw], [0, cy], [hl, cy - hw], [hl, cy - t], [cx - t, cy - t], [cx - t, hl], [cx - hw, hl],
    ]);
  },
  plus: ({ w, h, ss, adj, P }) => {
    const x = (ss * clampAdj(adj('adj', 25000), 0, 50000)) / 100000;
    P().poly([[x, 0], [w - x, 0], [w - x, x], [w, x], [w, h - x], [w - x, h - x], [w - x, h], [x, h], [x, h - x], [0, h - x], [0, x], [x, x]]);
  },
  star4: (g) => starPreset(g, 4, 12500),
  star5: (g) => starPreset(g, 5, 19098),
  star6: (g) => starPreset(g, 6, 28868),
  star7: (g) => starPreset(g, 7, 34601),
  star8: (g) => starPreset(g, 8, 37500),
  star10: (g) => starPreset(g, 10, 42533),
  star12: (g) => starPreset(g, 12, 37500),
  star16: (g) => starPreset(g, 16, 37500),
  star24: (g) => starPreset(g, 24, 37500),
  star32: (g) => starPreset(g, 32, 37500),
  gear6: ({ w, h, P }) => { P().poly(star(6, 0.78, w, h)); },
  gear9: ({ w, h, P }) => { P().poly(star(9, 0.8, w, h)); },
  flowChartPredefinedProcess: ({ w, h, P }) => {
    P().rect(0, 0, w, h);
    P(false).poly([[w / 8, 0], [w / 8, h]], false).M((7 * w) / 8, 0).L((7 * w) / 8, h);
  },
  flowChartInternalStorage: ({ w, h, P }) => {
    P().rect(0, 0, w, h);
    P(false).poly([[w / 8, 0], [w / 8, h]], false).M(0, h / 8).L(w, h / 8);
  },
  flowChartDocument: ({ w, h, P }) => {
    const y = (v) => (h * v) / 21600;
    P().M(0, 0).L(w, 0).L(w, y(17322)).C(w / 2, y(17322), w / 2, y(23922), 0, y(20172)).Z();
  },
  flowChartPunchedCard: ({ w, h, P }) => { P().poly([[0, h / 5], [w / 5, 0], [w, 0], [w, h], [0, h]]); },
  flowChartOffpageConnector: ({ w, h, P }) => { P().poly([[0, 0], [w, 0], [w, (4 * h) / 5], [w / 2, h], [0, (4 * h) / 5]]); },
  flowChartDelay: ({ w, h, P }) => { P().M(0, 0).L(w / 2, 0).arc(w / 2, h / 2, 270, 180).L(0, h).Z(); },
  flowChartDisplay: ({ w, h, P }) => { P().M(0, h / 2).L(w / 6, 0).L((5 * w) / 6, 0).arc(w / 6, h / 2, 270, 180).L(w / 6, h).Z(); },
  flowChartOnlineStorage: ({ w, h, P }) => { P().M(w / 6, 0).L(w, 0).arc(w / 6, h / 2, 270, -180).L(w / 6, h).arc(w / 6, h / 2, 90, 180).Z(); },
  can: ({ w, h, ss, adj, P }) => {
    const ry = (ss * clampAdj(adj('adj', 25000), 0, (50000 * h) / ss)) / 200000;
    P().M(0, ry).L(0, h - ry).arc(w / 2, ry, 180, -180).L(w, ry).arc(w / 2, ry, 0, -180).Z();
    P(false).M(0, ry).arc(w / 2, ry, 180, -180);
    return { rect: [0, 2 * ry, w, h - ry] };
  },
  flowChartMagneticDrum: ({ w, h, P }) => {
    const rx = w / 6;
    P().M(rx, 0).L(w - rx, 0).arc(rx, h / 2, 270, 180).L(rx, h).arc(rx, h / 2, 90, 180).Z();
    P(false).M(w - rx, h).arc(rx, h / 2, 90, 180);
  },
  cube: ({ w, h, ss, adj, P }) => {
    const d = (ss * clampAdj(adj('adj', 25000), 0, 100000)) / 100000;
    P().poly([[0, d], [w - d, d], [w - d, h], [0, h]]);
    P().poly([[0, d], [d, 0], [w, 0], [w - d, d]]);
    P().poly([[w - d, d], [w, 0], [w, h - d], [w - d, h]]);
    return { rect: [0, d, w - d, h] };
  },
  flowChartSort: ({ w, h, P }) => { P().poly([[w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]]); P(false).M(0, h / 2).L(w, h / 2); },
  flowChartCollate: ({ w, h, P }) => { P().poly([[0, 0], [w, 0], [0, h], [w, h]]); },
  flowChartOr: ({ w, h, P }) => { P().ellipse(w / 2, h / 2, w / 2, h / 2); P(false).M(w / 2, 0).L(w / 2, h).M(0, h / 2).L(w, h / 2); },
  flowChartSummingJunction: ({ w, h, P }) => {
    P().ellipse(w / 2, h / 2, w / 2, h / 2);
    const [x1, y1] = ellipsePoint(w / 2, h / 2, w / 2, h / 2, 225), [x2, y2] = ellipsePoint(w / 2, h / 2, w / 2, h / 2, 45);
    const [x3, y3] = ellipsePoint(w / 2, h / 2, w / 2, h / 2, 315), [x4, y4] = ellipsePoint(w / 2, h / 2, w / 2, h / 2, 135);
    P(false).M(x1, y1).L(x2, y2).M(x3, y3).L(x4, y4);
  },
  flowChartOfflineStorage: ({ w, h, P }) => { P().poly([[0, 0], [w, 0], [w / 2, h]]); P(false).M((2 * w) / 5, (4 * h) / 5).L((3 * w) / 5, (4 * h) / 5); },
  flowChartPunchedTape: ({ w, h, P }) => {
    P().M(0, h / 10).Q(w / 4, (3 * h) / 10, w / 2, h / 10).Q((3 * w) / 4, -h / 10, w, h / 10)
      .L(w, (9 * h) / 10).Q((3 * w) / 4, (7 * h) / 10, w / 2, (9 * h) / 10).Q(w / 4, (11 * h) / 10, 0, (9 * h) / 10).Z();
  },
  donut: ({ w, h, ss, adj, P }) => {
    const d = (ss * clampAdj(adj('adj', 25000), 0, 50000)) / 100000;
    P().ellipse(w / 2, h / 2, w / 2, h / 2).ellipse(w / 2, h / 2, Math.max(0, w / 2 - d), Math.max(0, h / 2 - d), true);
  },
  noSmoking: ({ w, h, ss, adj, P }) => {
    const d = (ss * clampAdj(adj('adj', 18750), 0, 50000)) / 100000;
    P().ellipse(w / 2, h / 2, w / 2, h / 2).ellipse(w / 2, h / 2, Math.max(0, w / 2 - d), Math.max(0, h / 2 - d), true);
  },
  blockArc: ({ w, h, ss, adj, P }) => {
    const st = adj('adj1', 10800000) / ANGLE, en = adj('adj2', 0) / ANGLE;
    const d = (ss * clampAdj(adj('adj3', 25000), 0, 50000)) / 100000;
    const sw = sweep(st, en), irx = Math.max(0, w / 2 - d), iry = Math.max(0, h / 2 - d);
    const p = P();
    p.M(...ellipsePoint(w / 2, h / 2, w / 2, h / 2, st)).arc(w / 2, h / 2, st, sw);
    p.L(...ellipsePoint(w / 2, h / 2, irx, iry, en)).arc(irx, iry, en, -sw).Z();
  },
  arc: ({ w, h, adj, P }) => {
    const st = adj('adj1', 16200000) / ANGLE, sw = sweep(st, adj('adj2', 0) / ANGLE);
    P(true, false).M(w / 2, h / 2).L(...ellipsePoint(w / 2, h / 2, w / 2, h / 2, st)).arc(w / 2, h / 2, st, sw).Z();
    P(false).M(...ellipsePoint(w / 2, h / 2, w / 2, h / 2, st)).arc(w / 2, h / 2, st, sw);
  },
  pie: ({ w, h, adj, P }) => {
    const st = adj('adj1', 0) / ANGLE, sw = sweep(st, adj('adj2', 16200000) / ANGLE);
    P().M(w / 2, h / 2).L(...ellipsePoint(w / 2, h / 2, w / 2, h / 2, st)).arc(w / 2, h / 2, st, sw).Z();
  },
  chord: ({ w, h, adj, P }) => {
    const st = adj('adj1', 2700000) / ANGLE, sw = sweep(st, adj('adj2', 16200000) / ANGLE);
    P().M(...ellipsePoint(w / 2, h / 2, w / 2, h / 2, st)).arc(w / 2, h / 2, st, sw).Z();
  },
  pieWedge: ({ w, h, P }) => { P().M(0, h).arc(w, h, 180, 90).L(w, h).Z(); },
  frame: ({ w, h, ss, adj, P }) => {
    const d = (ss * clampAdj(adj('adj1', 12500), 0, 50000)) / 100000;
    P().rect(0, 0, w, h).rect(d, d, Math.max(0, w - 2 * d), Math.max(0, h - 2 * d), true);
    return { rect: [d, d, w - d, h - d] };
  },
  halfFrame: ({ w, h, ss, adj, P }) => {
    const y1 = (ss * adj('adj1', 33333)) / 100000, x1 = (ss * adj('adj2', 33333)) / 100000;
    P().poly([[0, 0], [w, 0], [w - (h ? (y1 * w) / h : 0), y1], [x1, y1], [x1, h - (w ? (x1 * h) / w : 0)], [0, h]]);
  },
  corner: ({ w, h, ss, adj, P }) => {
    const dy = (ss * adj('adj1', 50000)) / 100000, dx = (ss * adj('adj2', 50000)) / 100000;
    P().poly([[0, 0], [dx, 0], [dx, h - dy], [w, h - dy], [w, h], [0, h]]);
  },
  diagStripe: ({ w, h, adj, P }) => {
    const a = adj('adj', 50000) / 100000;
    P().poly([[0, h * a], [w * a, 0], [w, 0], [0, h]]);
  },
  teardrop: ({ w, h, adj, P }) => {
    const a = clampAdj(adj('adj', 100000), 0, 200000) / 100000;
    P().M(0, h / 2).arc(w / 2, h / 2, 180, 90).L(w / 2 + (w / 2) * a, h / 2 - (h / 2) * a).L(w, h / 2).arc(w / 2, h / 2, 0, 180).Z();
    return { rect: inscribed(w, h) };
  },
  heart: ({ w, h, P }) => {
    const hc = w / 2, dx1 = (w * 49) / 48, dx2 = (w * 10) / 48, y1 = -h / 3;
    P().M(hc, h / 4).C(hc + dx2, y1, hc + dx1, h / 4, hc, h).C(hc - dx1, h / 4, hc - dx2, y1, hc, h / 4).Z();
  },
  lightningBolt: ({ w, h, P }) => { P().poly(LIGHTNING.map(([x, y]) => [(x * w) / 21600, (y * h) / 21600])); },
  sun: ({ w, h, adj, P }) => {
    const a = clampAdj(adj('adj', 25000), 12500, 46875) / 100000;
    const r = 0.5 - a;
    P().ellipse(w / 2, h / 2, w * r * 0.72, h * r * 0.72);
    for (let i = 0; i < 8; i++) {
      const ang = i * 45 * RAD, spread = 7 * RAD, inner = r * 0.9;
      P().poly([
        [w / 2 + w * 0.5 * Math.cos(ang), h / 2 + h * 0.5 * Math.sin(ang)],
        [w / 2 + w * inner * Math.cos(ang + spread), h / 2 + h * inner * Math.sin(ang + spread)],
        [w / 2 + w * inner * Math.cos(ang - spread), h / 2 + h * inner * Math.sin(ang - spread)],
      ]);
    }
  },
  moon: ({ w, h, ss, adj, P }) => {
    const g = (ss * clampAdj(adj('adj', 50000), 0, 87500)) / 100000;
    P().M(w, 0).arc(w, h / 2, 270, -180).arc(Math.max(0.01, w - g), h / 2, 90, 180).Z();
  },
  smileyFace: ({ w, h, adj, P }) => {
    P().ellipse(w / 2, h / 2, w / 2, h / 2);
    const er = w * 0.06;
    P().ellipse(w * 0.35, h * 0.38, er, er * (h / w));
    P().ellipse(w * 0.65, h * 0.38, er, er * (h / w));
    const smile = (adj('adj', 4653) / 4653) * h * 0.1;
    P(false).M(w * 0.28, h * 0.68).Q(w / 2, h * 0.68 + smile * 1.6, w * 0.72, h * 0.68);
    return { rect: inscribed(w, h) };
  },
  cloud: ({ w, h, P }) => { cloudPath(P(), w, h); return { rect: inscribed(w, h) }; },
  cloudCallout: ({ w, h, adj, P }) => {
    cloudPath(P(), w, h);
    const tx = w / 2 + (w * adj('adj1', -20833)) / 100000, ty = h / 2 + (h * adj('adj2', 62500)) / 100000;
    const r = Math.min(w, h) * 0.05;
    P().ellipse(tx, ty, r, r);
    P().ellipse((tx * 2 + w / 2) / 3, (ty * 2 + h / 2) / 3, r * 1.5, r * 1.5);
    return { rect: inscribed(w, h) };
  },
  wedgeRectCallout: ({ w, h, adj, P }) => {
    wedgeRect(P(), w, h, w / 2 + (w * adj('adj1', -20833)) / 100000, h / 2 + (h * adj('adj2', 62500)) / 100000, 0);
  },
  wedgeRoundRectCallout: ({ w, h, ss, adj, P }) => {
    wedgeRect(P(), w, h, w / 2 + (w * adj('adj1', -20833)) / 100000, h / 2 + (h * adj('adj2', 62500)) / 100000, (ss * adj('adj3', 16667)) / 100000);
  },
  wedgeEllipseCallout: ({ w, h, adj, P }) => {
    const tx = w / 2 + (w * adj('adj1', -20833)) / 100000, ty = h / 2 + (h * adj('adj2', 62500)) / 100000;
    const inside = !w || !h || ((tx - w / 2) / (w / 2)) ** 2 + ((ty - h / 2) / (h / 2)) ** 2 <= 1;
    const p = P();
    if (inside) p.ellipse(w / 2, h / 2, w / 2, h / 2);
    else {
      const dir = Math.atan2((ty - h / 2) / h, (tx - w / 2) / w) / RAD, spread = 11;
      p.M(...ellipsePoint(w / 2, h / 2, w / 2, h / 2, dir + spread)).arc(w / 2, h / 2, dir + spread, 360 - 2 * spread).L(tx, ty).Z();
    }
    return { rect: inscribed(w, h) };
  },
  leftBracket: ({ w, h, ss, adj, P }) => {
    const ry = Math.min((ss * adj('adj', 8333)) / 100000, h / 2);
    const draw = (p) => p.M(w, 0).arc(w, ry, 270, -90).L(0, h - ry).arc(w, ry, 180, -90);
    draw(P(true, false)).Z();
    draw(P(false));
  },
  rightBracket: (g) => mirrorPreset('leftBracket', g, 'x'),
  leftBrace: ({ w, h, ss, adj, P }) => {
    const yp = (h * clampAdj(adj('adj2', 50000), 0, 100000)) / 100000;
    const ry = Math.min((ss * adj('adj1', 8333)) / 100000, yp / 2, (h - yp) / 2);
    const draw = (p) => p.M(w, 0).arc(w / 2, ry, 270, -90).L(w / 2, yp - ry).arc(w / 2, ry, 0, 90)
      .arc(w / 2, ry, 270, 90).L(w / 2, h - ry).arc(w / 2, ry, 180, -90);
    draw(P(true, false)).Z();
    draw(P(false));
  },
  rightBrace: (g) => mirrorPreset('leftBrace', g, 'x'),
  bracketPair: ({ w, h, ss, adj, P }) => {
    const r = Math.min((ss * adj('adj', 16667)) / 100000, w / 2, h / 2);
    cornerRect(P(true, false), w, h, [['round', r], ['round', r], ['round', r], ['round', r]]);
    P(false).M(r, h).arc(r, r, 90, 90).L(0, r).arc(r, r, 180, 90).M(w - r, 0).arc(r, r, 270, 90).L(w, h - r).arc(r, r, 0, 90);
  },
  bracePair: ({ w, h, ss, adj, P }) => {
    const d = Math.min((ss * adj('adj', 8333)) / 100000, w / 4, h / 4);
    const bw = 2 * d;
    P(true, false).rect(0, 0, w, h);
    P(false).M(bw, 0).arc(d, d, 270, -90).L(d, h / 2 - d).arc(d, d, 0, 90).arc(d, d, 270, 90).L(d, h - d).arc(d, d, 180, -90)
      .M(w - bw, 0).arc(d, d, 270, 90).L(w - d, h / 2 - d).arc(d, d, 180, -90).arc(d, d, 270, -90).L(w - d, h - d).arc(d, d, 0, 90);
  },
  line: ({ w, h, P }) => { P(false).M(0, 0).L(w, h); },
  bentConnector2: ({ w, h, P }) => { P(false).M(0, 0).L(w, 0).L(w, h); },
  bentConnector3: ({ w, h, adj, P }) => {
    const x = (w * adj('adj1', 50000)) / 100000;
    P(false).M(0, 0).L(x, 0).L(x, h).L(w, h);
  },
  bentConnector4: ({ w, h, adj, P }) => {
    const x = (w * adj('adj1', 50000)) / 100000, y = (h * adj('adj2', 50000)) / 100000;
    P(false).M(0, 0).L(x, 0).L(x, y).L(w, y).L(w, h);
  },
  bentConnector5: ({ w, h, adj, P }) => {
    const x1 = (w * adj('adj1', 50000)) / 100000, y = (h * adj('adj2', 50000)) / 100000, x3 = (w * adj('adj3', 50000)) / 100000;
    P(false).M(0, 0).L(x1, 0).L(x1, y).L(x3, y).L(x3, h).L(w, h);
  },
  curvedConnector2: ({ w, h, P }) => { P(false).M(0, 0).C(w / 2, 0, w, h / 2, w, h); },
  curvedConnector3: ({ w, h, adj, P }) => {
    const x = (w * adj('adj1', 50000)) / 100000;
    P(false).M(0, 0).C(x / 2, 0, x, h / 4, x, h / 2).C(x, (3 * h) / 4, (x + w) / 2, h, w, h);
  },
  wave: ({ w, h, adj, P }) => {
    const dy1 = (h * clampAdj(adj('adj1', 12500), 0, 20000)) / 100000, dy2 = (dy1 * 10) / 3;
    P().M(0, dy1).C(w / 3, dy1 - dy2, (2 * w) / 3, dy1 + dy2, w, dy1)
      .L(w, h - dy1).C((2 * w) / 3, h - dy1 + dy2, w / 3, h - dy1 - dy2, 0, h - dy1).Z();
    return { rect: [0, dy1 * 2, w, h - dy1 * 2] };
  },
  doubleWave: ({ w, h, adj, P }) => {
    const dy1 = (h * clampAdj(adj('adj1', 6250), 0, 12500)) / 100000, dy2 = (dy1 * 10) / 3;
    P().M(0, dy1).C(w / 6, dy1 - dy2, w / 3, dy1 + dy2, w / 2, dy1).C((2 * w) / 3, dy1 - dy2, (5 * w) / 6, dy1 + dy2, w, dy1)
      .L(w, h - dy1).C((5 * w) / 6, h - dy1 + dy2, (2 * w) / 3, h - dy1 - dy2, w / 2, h - dy1)
      .C(w / 3, h - dy1 + dy2, w / 6, h - dy1 - dy2, 0, h - dy1).Z();
    return { rect: [0, dy1 * 2, w, h - dy1 * 2] };
  },
  foldedCorner: ({ w, h, ss, adj, P }) => {
    const d = (ss * clampAdj(adj('adj', 16667), 0, 50000)) / 100000;
    P().poly([[0, 0], [w, 0], [w, h - d], [w - d, h], [0, h]]);
    P().poly([[w - d, h], [w - d + d / 5, h - d + d / 5], [w, h - d]]);
  },
  bevel: ({ w, h, ss, adj, P }) => {
    const d = (ss * clampAdj(adj('adj', 12500), 0, 50000)) / 100000;
    P().rect(0, 0, w, h);
    P(false).rect(d, d, w - 2 * d, h - 2 * d).M(0, 0).L(d, d).M(w, 0).L(w - d, d).M(w, h).L(w - d, h - d).M(0, h).L(d, h - d);
    return { rect: [d, d, w - d, h - d] };
  },
  mathPlus: ({ w, h, ss, adj, P }) => {
    const t = (ss * clampAdj(adj('adj1', 23520), 0, 73490)) / 200000, dx = (w * 73490) / 200000, dy = (h * 73490) / 200000;
    const cx = w / 2, cy = h / 2;
    P().poly([[cx - t, cy - dy], [cx + t, cy - dy], [cx + t, cy - t], [cx + dx, cy - t], [cx + dx, cy + t], [cx + t, cy + t],
      [cx + t, cy + dy], [cx - t, cy + dy], [cx - t, cy + t], [cx - dx, cy + t], [cx - dx, cy - t], [cx - t, cy - t]]);
  },
  mathMinus: ({ w, h, adj, P }) => {
    const t = (h * clampAdj(adj('adj1', 23520), 0, 100000)) / 200000, dx = (w * 73490) / 200000;
    P().rect(w / 2 - dx, h / 2 - t, 2 * dx, 2 * t);
  },
  mathMultiply: ({ w, h, ss, adj, P }) => {
    const t = (ss * clampAdj(adj('adj1', 23520), 0, 51965)) / 200000, arm = Math.min(w, h) * 0.36;
    const cx = w / 2, cy = h / 2, c = Math.SQRT1_2;
    const pts = [[-t, -arm], [t, -arm], [t, -t], [arm, -t], [arm, t], [t, t], [t, arm], [-t, arm], [-t, t], [-arm, t], [-arm, -t], [-t, -t]];
    P().poly(pts.map(([x, y]) => [cx + (x - y) * c, cy + (x + y) * c]));
  },
  mathEqual: ({ w, h, adj, P }) => {
    const t = (h * clampAdj(adj('adj1', 23520), 0, 36745)) / 100000, gap = (h * clampAdj(adj('adj2', 11760), 0, 100000)) / 100000;
    const dx = (w * 73490) / 200000, p = P();
    p.rect(w / 2 - dx, h / 2 - gap / 2 - t, 2 * dx, t).rect(w / 2 - dx, h / 2 + gap / 2, 2 * dx, t);
  },
  mathDivide: ({ w, h, ss, adj, P }) => {
    const t = (h * clampAdj(adj('adj1', 23520), 1000, 36745)) / 200000, dx = (w * 73490) / 200000, r = ss * 0.06;
    P().rect(w / 2 - dx, h / 2 - t, 2 * dx, 2 * t).ellipse(w / 2, h * 0.22, r, r).ellipse(w / 2, h * 0.78, r, r);
  },
  funnel: ({ w, h, P }) => { P().M(0, 0).L(w, 0).L(w * 0.6, h * 0.9).L(w * 0.6, h).L(w * 0.4, h).L(w * 0.4, h * 0.9).Z(); },
  verticalScroll: ({ w, h, ss, P }) => { const r = ss / 16; cornerRect(P(), w, h, [['round', r], ['round', r], ['round', r], ['round', r]]); },
  horizontalScroll: ({ w, h, ss, P }) => { const r = ss / 16; cornerRect(P(), w, h, [['round', r], ['round', r], ['round', r], ['round', r]]); },
};
PRESETS.flowChartProcess = PRESETS.rect;
PRESETS.flowChartConnector = PRESETS.ellipse;
PRESETS.flowChartDecision = PRESETS.diamond;
PRESETS.flowChartExtract = (g) => PRESETS.triangle({ ...g, adj: () => 50000 });
PRESETS.flowChartMagneticDisk = (g) => PRESETS.can({ ...g, adj: () => 25000 });
PRESETS.flowChartMagneticTape = PRESETS.ellipse;
PRESETS.flowChartMultidocument = PRESETS.flowChartDocument;
PRESETS.cross = PRESETS.plus;
PRESETS.straightConnector1 = PRESETS.line;
PRESETS.curvedConnector4 = PRESETS.curvedConnector3;
PRESETS.curvedConnector5 = PRESETS.curvedConnector3;
PRESETS.stripedRightArrow = PRESETS.rightArrow;
PRESETS.mathNotEqual = PRESETS.mathEqual;

function starPreset({ w, h, adj, P }, n, dflt) {
  const ratio = (clampAdj(adj('adj', dflt), 0, 50000) / 50000);
  P().poly(star(n, ratio, w, h));
  return { rect: inscribed(w, h, ratio) };
}
function mirrorPreset(name, g, axis) {
  const before = g.paths.length;
  const out = PRESETS[name](g);
  const mine = g.paths.slice(before);
  if (axis === 'x') mirrorX(mine, g.w); else mirrorY(mine, g.h);
  if (out?.rect) {
    const [l, t, r, b] = out.rect;
    out.rect = axis === 'x' ? [g.w - r, t, g.w - l, b] : [l, g.h - b, r, g.h - t];
  }
  return out;
}
/* scalloped outline: bumps bulging out from an ellipse, slightly irregular like PowerPoint's */
function cloudPath(p, w, h) {
  const n = 11, jitter = [1, 0.86, 1.08, 0.92, 1.04, 0.88, 1.1, 0.94, 1, 0.9, 1.06];
  const at = (deg, k) => [w / 2 + w * 0.36 * k * Math.cos(deg * RAD), h / 2 + h * 0.34 * k * Math.sin(deg * RAD)];
  for (let i = 0; i < n; i++) {
    const a0 = -100 + (360 * i) / n, a1 = a0 + 360 / n, mid = (a0 + a1) / 2;
    const [x0, y0] = at(a0, 1), [x1, y1] = at(a1, 1), [cx, cy] = at(mid, 1.42 * jitter[i]);
    if (!i) p.M(x0, y0);
    p.C(x0 + (cx - x0) * 0.9, y0 + (cy - y0) * 0.9, x1 + (cx - x1) * 0.9, y1 + (cy - y1) * 0.9, x1, y1);
  }
  p.Z();
}
const inscribed = (w, h, k = 1) => {
  const i = 1 - Math.SQRT1_2 * k;
  return [(w / 2) * i, (h / 2) * i, w - (w / 2) * i, h - (h / 2) * i];
};
const clampAdj = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const sweep = (st, en) => {
  const s = (((en - st) % 360) + 360) % 360;
  return s || 360;
};

function readAdjust(avLst) {
  const out = {};
  for (const gd of kids(avLst, 'gd')) {
    const m = (attr(gd, 'fmla') || '').match(/^val\s+(-?[\d.]+)/);
    if (m) out[attr(gd, 'name')] = +m[1];
  }
  return out;
}

const CALLOUT_RE = /^(accentBorder|border|accent)?Callout([123])$/i;

/** Paths for a preset shape. `avLst` is the a:avLst element (or null). */
export function presetGeometry(prst, w, h, avLst) {
  const values = readAdjust(avLst);
  const paths = [];
  const g = {
    w: Math.max(w, 0), h: Math.max(h, 0), ss: Math.min(w, h) || Math.max(w, h) || 1, paths,
    adj: (name, dflt) => (values[name] ?? (name === 'adj' ? values.adj1 : name === 'adj1' ? values.adj : undefined) ?? dflt),
    P: (fill = true, stroke = true) => { const p = new Path(fill, stroke); paths.push(p); return p; },
  };
  let builder = PRESETS[prst];
  let out;
  const callout = prst.match(CALLOUT_RE);
  if (!builder && callout) {
    const border = /border/i.test(callout[1] || '');
    g.P(true, border).rect(0, 0, w, h);
    const d = CALLOUT_LINES[callout[2]];
    const line = g.P(false);
    for (let i = 0; i < d.length; i += 2) {
      const y = (h * g.adj('adj' + (i + 1), d[i])) / 100000, x = (w * g.adj('adj' + (i + 2), d[i + 1])) / 100000;
      if (i === 0) line.M(x, y); else line.L(x, y);
    }
    return { paths, rect: [0, 0, w, h] };
  }
  if (!builder) {
    const n = prst.toLowerCase();
    builder = /callout|actionbutton|ribbon|scroll|plaque|tab|chart/.test(n) ? PRESETS.rect
      : /uparrow/.test(n) ? PRESETS.upArrow : /downarrow/.test(n) ? PRESETS.downArrow
        : /leftarrow/.test(n) ? PRESETS.leftArrow : /arrow/.test(n) ? PRESETS.rightArrow
          : /circular/.test(n) ? PRESETS.blockArc : PRESETS.rect;
  }
  if (w > 0 || h > 0) out = builder(g);
  return { paths, rect: out?.rect || [0, 0, w, h] };
}

/* ── custom geometry + guide formulas ────────────────────────── */
function guideVars(w, h) {
  const ss = Math.min(w, h), ls = Math.max(w, h);
  const v = {
    w, h, l: 0, t: 0, r: w, b: h, hc: w / 2, vc: h / 2, ss, ls,
    cd2: 10800000, cd4: 5400000, cd8: 2700000, '3cd4': 16200000, '3cd8': 8100000, '5cd8': 13500000, '7cd8': 18900000,
  };
  for (const d of [2, 3, 4, 5, 6, 8, 10, 12, 16, 32]) { v['wd' + d] = w / d; v['hd' + d] = h / d; v['ssd' + d] = ss / d; }
  return v;
}
function evalFormula(f, v) {
  const [op, ...args] = String(f || '').trim().split(/\s+/);
  const a = args.map(x => (x in v ? v[x] : Number(x) || 0));
  const ang = (x) => (x / ANGLE) * RAD;
  switch (op) {
    case 'val': return a[0];
    case '*/': return a[2] ? (a[0] * a[1]) / a[2] : 0;
    case '+-': return a[0] + a[1] - a[2];
    case '+/': return a[2] ? (a[0] + a[1]) / a[2] : 0;
    case '?:': return a[0] > 0 ? a[1] : a[2];
    case 'abs': return Math.abs(a[0]);
    case 'at2': return (Math.atan2(a[1], a[0]) / RAD) * ANGLE;
    case 'cat2': return a[0] * Math.cos(Math.atan2(a[2], a[1]));
    case 'sat2': return a[0] * Math.sin(Math.atan2(a[2], a[1]));
    case 'cos': return a[0] * Math.cos(ang(a[1]));
    case 'sin': return a[0] * Math.sin(ang(a[1]));
    case 'tan': return a[0] * Math.tan(ang(a[1]));
    case 'max': return Math.max(a[0], a[1]);
    case 'min': return Math.min(a[0], a[1]);
    case 'mod': return Math.sqrt(a[0] ** 2 + a[1] ** 2 + a[2] ** 2);
    case 'pin': return Math.max(a[0], Math.min(a[2], a[1]));
    case 'sqrt': return Math.sqrt(Math.max(0, a[0]));
    default: return 0;
  }
}

const EMU = 12700;
/** Paths for a:custGeom, sized to w×h points. */
export function customGeometry(custGeom, w, h) {
  const vars = guideVars(w * EMU, h * EMU);
  for (const list of ['avLst', 'gdLst']) {
    for (const gd of kids(kid(custGeom, list), 'gd')) vars[attr(gd, 'name')] = evalFormula(attr(gd, 'fmla'), vars);
  }
  const val = (x) => (x == null ? 0 : x in vars ? vars[x] : Number(x) || 0);
  const paths = [];
  for (const pe of kids(kid(custGeom, 'pathLst'), 'path')) {
    const pw = num(attr(pe, 'w')), ph = num(attr(pe, 'h'));
    const sx = pw ? w / pw : 1 / EMU, sy = ph ? h / ph : 1 / EMU;
    const p = new Path(attr(pe, 'fill') !== 'none', !/^(0|false)$/.test(attr(pe, 'stroke') || ''));
    const pt = (el) => [val(attr(el, 'x')) * sx, val(attr(el, 'y')) * sy];
    for (const c of pe.children) {
      const pts = kids(c, 'pt').map(pt);
      switch (c.localName) {
        case 'moveTo': if (pts[0]) p.M(...pts[0]); break;
        case 'lnTo': if (pts[0]) p.L(...pts[0]); break;
        case 'cubicBezTo': if (pts.length === 3) p.C(...pts[0], ...pts[1], ...pts[2]); break;
        case 'quadBezTo': if (pts.length === 2) p.Q(...pts[0], ...pts[1]); break;
        case 'arcTo':
          if (!p.cmds.length) p.M(0, 0);
          p.arc(val(attr(c, 'wR')) * sx, val(attr(c, 'hR')) * sy, val(attr(c, 'stAng')) / ANGLE, val(attr(c, 'swAng')) / ANGLE);
          break;
        case 'close': p.Z(); break;
      }
    }
    if (p.cmds.length) paths.push(p);
  }
  let rect = [0, 0, w, h];
  const tr = kid(custGeom, 'rect');
  if (tr) {
    const X = (k) => val(attr(tr, k)) / EMU;
    rect = [X('l'), X('t'), X('r'), X('b')];
    if (!(rect[2] > rect[0]) || !(rect[3] > rect[1])) rect = [0, 0, w, h];
  }
  return { paths, rect };
}

/** Geometry for an spPr: prstGeom or custGeom (rect when neither). */
export function shapeGeometry(spPr, w, h) {
  const cust = kid(spPr, 'custGeom');
  if (cust) return customGeometry(cust, w, h);
  const prst = kid(spPr, 'prstGeom');
  return presetGeometry(attr(prst, 'prst') || 'rect', w, h, kid(prst, 'avLst'));
}

/* ── output helpers ────────────────────────────────────────── */
const fmt = (n) => (Math.round(n * 1000) / 1000).toString();
export function toSvgPath(path) {
  return path.cmds.map(c => c[0] + c.slice(1).map(fmt).join(' ')).join(' ');
}

/** Start/end points with the direction the line travels there (for arrowheads). */
export function pathEnds(path) {
  const pts = [];
  for (const c of path.cmds) {
    if (c[0] === 'M' || c[0] === 'L') pts.push([[c[1], c[2]], [c[1], c[2]]]);
    else if (c[0] === 'C') pts.push([[c[1], c[2]], [c[5], c[6]], [c[3], c[4]]]);
  }
  if (pts.length < 2) return null;
  const first = pts[0][1], second = pts[1][0];
  const last = pts[pts.length - 1];
  const lastPt = last[1], before = last.length === 3 ? last[2] : pts[pts.length - 2][1];
  const dir = (a, b) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
    return [dx / len, dy / len];
  };
  let s2 = second;
  if (Math.hypot(second[0] - first[0], second[1] - first[1]) < 1e-6 && pts[1][1]) s2 = pts[1][1];
  return {
    start: { x: first[0], y: first[1], dir: dir(s2, first) },     // pointing outward from the line
    end: { x: lastPt[0], y: lastPt[1], dir: dir(before, lastPt) },
  };
}

const END_SIZE = { sm: 2, med: 3, lg: 5 };
/** Arrowhead outline at (x, y) pointing along dir. type: triangle | stealth | arrow | diamond | oval */
export function arrowHead(type, x, y, [dx, dy], lineWidth, wSize = 'med', lenSize = 'med') {
  const base = Math.max(lineWidth, 1.5);
  const hw = (base * (END_SIZE[wSize] || 3)) / 2, len = base * (END_SIZE[lenSize] || 3);
  const nx = -dy, ny = dx;
  const at = (along, across) => [x + dx * along + nx * across, y + dy * along + ny * across];
  const p = new Path(type !== 'arrow', type === 'arrow');
  switch (type) {
    case 'arrow': p.poly([at(-len, hw), [x, y], at(-len, -hw)], false); break;
    case 'stealth': p.poly([[x, y], at(-len, hw), at(-len * 0.6, 0), at(-len, -hw)]); break;
    case 'diamond': p.poly([at(len / 2, 0), at(0, hw), at(-len / 2, 0), at(0, -hw)]); break;
    case 'oval': p.ellipse(x, y, len / 2, hw); break;
    default: p.poly([[x, y], at(-len, hw), at(-len, -hw)]);
  }
  return p;
}
