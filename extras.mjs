/*
 * Canvi extras with no dependencies: procedural background patterns (SVG), brand kits and the brand defaults applied to new designs.
 */

/** Seeded random numbers, so the same seed gives the same background. */
function rng(seed) { let a = (Number(seed) || 1) >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const okHex = c => /^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(String(c || ''));

export const PATTERNS = ['dots', 'grid', 'lines', 'waves', 'topo', 'blobs', 'mesh', 'noise'];

/**
 * SVG of a background pattern sized w x h.
 * spec: { kind, colors: [background, ink, ink2?], seed, density (0.3-3, default 1), opacity (0-1 of the ink, default 0.35) }
 */
export function patternSvg(spec, w, h) {
  const kind = PATTERNS.includes(spec.kind) ? spec.kind : 'dots';
  const cols = (Array.isArray(spec.colors) ? spec.colors : []).filter(okHex);
  const bg = cols[0] || '#ffffff', ink = cols[1] || '#1b1d2a', ink2 = cols[2] || ink;
  const R = rng(spec.seed ?? 7), dens = Math.min(Math.max(+spec.density || 1, 0.3), 3), op = Math.min(Math.max(spec.opacity ?? 0.35, 0.02), 1);
  const u = Math.max(w, h) / (24 * dens); // base cell
  let body = '';
  if (kind === 'dots') {
    const s = u * 1.2; for (let y = s / 2; y < h; y += s) for (let x = s / 2; x < w; x += s) body += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(s * 0.09).toFixed(1)}"/>`;
    body = `<g fill="${ink}" fill-opacity="${op}">${body}</g>`;
  } else if (kind === 'grid') {
    const s = u * 1.6; let d = ''; for (let x = 0; x <= w; x += s) d += `M${x.toFixed(1)} 0V${h}`; for (let y = 0; y <= h; y += s) d += `M0 ${y.toFixed(1)}H${w}`;
    body = `<path d="${d}" stroke="${ink}" stroke-opacity="${op}" stroke-width="${Math.max(1, u * 0.04).toFixed(1)}" fill="none"/>`;
  } else if (kind === 'lines') {
    const s = u * 0.9; let d = ''; for (let k = -h; k < w; k += s) d += `M${k.toFixed(1)} ${h}L${(k + h).toFixed(1)} 0`;
    body = `<path d="${d}" stroke="${ink}" stroke-opacity="${op}" stroke-width="${Math.max(1, u * 0.06).toFixed(1)}" fill="none"/>`;
  } else if (kind === 'waves' || kind === 'topo') {
    const n = Math.round((kind === 'topo' ? 22 : 10) * dens), amp = h / (kind === 'topo' ? 14 : 10), ph = R() * 6.28, f1 = 1.5 + R() * 2, f2 = 3 + R() * 3;
    for (let i = 0; i < n; i++) {
      const y0 = (h / n) * (i + 0.5); let d = '';
      for (let x = 0; x <= w; x += w / 60) { const t = x / w, y = y0 + amp * (Math.sin(t * f1 * 3.14 + ph + i * (kind === 'topo' ? 0.25 : 0.5)) * 0.7 + Math.sin(t * f2 * 3.14 + ph * 2 + i * 0.13) * 0.3); d += `${d ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`; }
      body += `<path d="${d}" stroke="${i % 2 ? ink2 : ink}" stroke-opacity="${op}" stroke-width="${Math.max(1, u * (kind === 'topo' ? 0.04 : 0.09)).toFixed(1)}" fill="none"/>`;
    }
  } else if (kind === 'blobs') {
    const n = Math.round(5 * dens) + 2;
    for (let i = 0; i < n; i++) {
      const cx = R() * w, cy = R() * h, r = Math.max(w, h) * (0.12 + R() * 0.2), pts = 7; let d = '';
      const P = Array.from({ length: pts }, (_, k) => { const a = (k / pts) * 6.283, rr = r * (0.75 + R() * 0.5); return [cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]; });
      P.forEach((p, k) => { const q = P[(k + 1) % pts], m = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]; d += k ? `Q${p[0].toFixed(1)} ${p[1].toFixed(1)} ${m[0].toFixed(1)} ${m[1].toFixed(1)}` : `M${m[0].toFixed(1)} ${m[1].toFixed(1)}`; });
      const p0 = P[0], m0 = [(P[pts - 1][0] + p0[0]) / 2, (P[pts - 1][1] + p0[1]) / 2]; d += `Q${P[pts - 1][0].toFixed(1)} ${P[pts - 1][1].toFixed(1)} ${m0[0].toFixed(1)} ${m0[1].toFixed(1)}Z`;
      body += `<path d="${d}" fill="${i % 2 ? ink2 : ink}" fill-opacity="${op}"/>`;
    }
  } else if (kind === 'mesh') {
    const stops = [ink, ink2, cols[3] || ink, cols[4] || ink2];
    body = `<defs><filter id="b" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${(Math.max(w, h) / 9).toFixed(0)}"/></filter></defs><g filter="url(#b)">${stops.map(c => `<circle cx="${(R() * w).toFixed(0)}" cy="${(R() * h).toFixed(0)}" r="${(Math.max(w, h) * (0.25 + R() * 0.2)).toFixed(0)}" fill="${c}" fill-opacity="${Math.min(1, op * 2).toFixed(2)}"/>`).join('')}</g>`;
  } else if (kind === 'noise') {
    body = `<filter id="n"><feTurbulence type="fractalNoise" baseFrequency="${(0.9 / dens).toFixed(2)}" numOctaves="3" seed="${Math.round(R() * 999)}" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 ${(op * 1.4).toFixed(2)} 0"/></filter><rect width="100%" height="100%" filter="url(#n)"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="${bg}"/>${body}</svg>`;
}
export const patternDataUrl = (spec, w, h) => `data:image/svg+xml;base64,${Buffer.from(patternSvg(spec, w, h)).toString('base64')}`;

/** Fills what the design left unset with the brand kit: palette, heading font on big or bold texts, body font on the rest. */
export function applyBrand(doc, kit) {
  if (!kit) return doc;
  if ((!doc.palette || !doc.palette.length) && Array.isArray(kit.palette)) doc.palette = kit.palette.slice();
  for (const pg of doc.pages || []) for (const el of pg.elements || []) {
    if (el.font || !['text', 'shape', 'table', 'chart'].includes(el.type)) continue;
    const big = el.type === 'text' && ((+el.size || 32) >= 40 || (+el.weight || 400) >= 700);
    const f = big ? kit.headFont || kit.bodyFont : kit.bodyFont || kit.headFont; if (f) el.font = f;
  }
  return doc;
}
