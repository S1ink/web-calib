// Turn a board layout into shapes at true scale: an SVG preview and a vector PDF.
import type { BoardLayout, CharucoTarget } from "./target";

export const PAPER = {
  A4: { w: 297, h: 210 },
  Letter: { w: 279.4, h: 215.9 },
  A3: { w: 420, h: 297 },
  Tabloid: { w: 431.8, h: 279.4 },
} as const;
export type PaperName = keyof typeof PAPER;

export interface Rect { x: number; y: number; w: number; h: number }

export interface Sheet {
  /** Page size (landscape), mm. */
  pageW: number;
  pageH: number;
  /** Black rectangles, mm from the page's top-left. */
  rects: Rect[];
  /** Board's top-left on the page. */
  boardX: number;
  boardY: number;
  boardW: number;
  boardH: number;
  /** 100 mm ruler: origin, ticks every mm (taller every 5 and 10). */
  ruler: { x: number; y: number; length: number };
  caption: string;
  fits: boolean;
}

const MARGIN_TOP = 10;
const FOOTER = 24; // ruler + caption

/** Lay out the board on a landscape page, merging marker cells into horizontal runs. */
export function layoutSheet(target: CharucoTarget, layout: BoardLayout, paper: PaperName): Sheet {
  const { w: pageW, h: pageH } = PAPER[paper];
  const sq = target.squareMm;
  const boardW = target.squaresX * sq;
  const boardH = target.squaresY * sq;
  const boardX = (pageW - boardW) / 2;
  const boardY = MARGIN_TOP + Math.max(0, (pageH - MARGIN_TOP - FOOTER - boardH) / 2);
  const fits = boardW <= pageW - 10 && boardH <= pageH - MARGIN_TOP - FOOTER;
  const rects = boardRects(layout, sq, target.markerMm, boardX, boardY);
  const caption =
    `ChArUco ${target.squaresX}x${target.squaresY}, square ${target.squareMm} mm, marker ${target.markerMm} mm, ${target.dictionary}. ` +
    `Print at 100% (Actual size). Check the ruler, then measure a square and enter the measured size.`;
  return {
    pageW, pageH, rects, boardX, boardY, boardW, boardH,
    ruler: { x: boardX, y: pageH - FOOTER + 8, length: 100 },
    caption, fits,
  };
}

/** Black rectangles of a board with its top-left at (x0, y0); marker cells merged into horizontal runs. */
export function boardRects(layout: BoardLayout, square: number, marker: number, x0: number, y0: number): Rect[] {
  const rects: Rect[] = [];
  for (const [c, r] of layout.black) rects.push({ x: x0 + c * square, y: y0 + r * square, w: square, h: square });
  const n = layout.cellsPerSide;
  const cell = marker / n;
  const inset = (square - marker) / 2;
  for (const m of layout.markers) {
    const mx = x0 + m.col * square + inset;
    const my = y0 + m.row * square + inset;
    for (let i = 0; i < n; i++) {
      let j = 0;
      while (j < n) {
        if (!m.cells[i * n + j]) { j++; continue; }
        const start = j;
        while (j < n && m.cells[i * n + j]) j++;
        rects.push({ x: mx + start * cell, y: my + i * cell, w: (j - start) * cell, h: cell });
      }
    }
  }
  return rects;
}

/** Preview of a board on a display (units: device pixels). */
export function screenSvg(layout: BoardLayout, width: number, height: number, squarePx: number, markerPx: number): string {
  const ox = Math.floor((width - layout.squaresX * squarePx) / 2);
  const oy = Math.floor((height - layout.squaresY * squarePx) / 2);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="#fff"/><g fill="#000">`,
    ...boardRects(layout, squarePx, markerPx, ox, oy).map((r) => `<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}"/>`),
    `</g></svg>`,
  ].join("");
}

const f = (v: number) => (Math.round(v * 1000) / 1000).toString();

export function sheetToSvg(s: Sheet): string {
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${f(s.pageW)}mm" height="${f(s.pageH)}mm" viewBox="0 0 ${f(s.pageW)} ${f(s.pageH)}">`,
    `<rect width="100%" height="100%" fill="#fff"/>`,
    `<g fill="#000">`,
    ...s.rects.map((r) => `<rect x="${f(r.x)}" y="${f(r.y)}" width="${f(r.w)}" height="${f(r.h)}"/>`),
    `</g>`,
    `<g stroke="#000" stroke-width="0.15">`,
    `<line x1="${f(s.ruler.x)}" y1="${f(s.ruler.y)}" x2="${f(s.ruler.x + s.ruler.length)}" y2="${f(s.ruler.y)}"/>`,
  ];
  for (let mm = 0; mm <= s.ruler.length; mm++) {
    const h = mm % 10 === 0 ? 4 : mm % 5 === 0 ? 2.5 : 1.5;
    parts.push(`<line x1="${f(s.ruler.x + mm)}" y1="${f(s.ruler.y)}" x2="${f(s.ruler.x + mm)}" y2="${f(s.ruler.y - h)}"/>`);
  }
  parts.push(`</g>`);
  parts.push(
    `<g font-family="Helvetica, Arial, sans-serif" font-size="3">`,
    `<text x="${f(s.ruler.x + s.ruler.length + 4)}" y="${f(s.ruler.y)}">← this ruler should measure exactly 100 mm</text>`,
    `<text x="${f(s.ruler.x)}" y="${f(s.ruler.y + 7)}" font-size="2.6">${escapeXml(s.caption)}</text>`,
    `</g></svg>`,
  );
  return parts.join("\n");
}

const escapeXml = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Minimal single-page vector PDF (rectangles, lines, Helvetica text). */
export function sheetToPdf(s: Sheet): Uint8Array {
  const pt = 72 / 25.4;
  const W = s.pageW * pt;
  const H = s.pageH * pt;
  const n = (v: number) => (Math.round(v * 1000) / 1000).toFixed(3);
  const ops: string[] = ["0 g"];
  for (const r of s.rects) ops.push(`${n(r.x * pt)} ${n(H - (r.y + r.h) * pt)} ${n(r.w * pt)} ${n(r.h * pt)} re`);
  ops.push("f");
  ops.push("0 G 0.425 w"); // 0.15 mm
  const line = (x1: number, y1: number, x2: number, y2: number) =>
    ops.push(`${n(x1 * pt)} ${n(H - y1 * pt)} m ${n(x2 * pt)} ${n(H - y2 * pt)} l S`);
  line(s.ruler.x, s.ruler.y, s.ruler.x + s.ruler.length, s.ruler.y);
  for (let mm = 0; mm <= s.ruler.length; mm++) {
    const h = mm % 10 === 0 ? 4 : mm % 5 === 0 ? 2.5 : 1.5;
    line(s.ruler.x + mm, s.ruler.y, s.ruler.x + mm, s.ruler.y - h);
  }
  const text = (x: number, y: number, size: number, t: string) =>
    ops.push(`BT /F1 ${n(size * pt)} Tf ${n(x * pt)} ${n(H - y * pt)} Td (${pdfString(t)}) Tj ET`);
  text(s.ruler.x + s.ruler.length + 4, s.ruler.y, 3, "<- this ruler should measure exactly 100 mm");
  text(s.ruler.x, s.ruler.y + 7, 2.6, s.caption);
  const content = ops.join("\n");

  const objects = [
    // PrintScaling /None asks viewers to default to "Actual size" in the print dialog.
    "<< /Type /Catalog /Pages 2 0 R /ViewerPreferences << /PrintScaling /None >> >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(W)} ${n(H)}] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.6\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) pdf += `${String(o).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

const pdfString = (t: string) => t.replace(/[\\()]/g, (c) => `\\${c}`).replace(/[^\x20-\x7e]/g, "?");
