#!/usr/bin/env node
/*
 * Canvi MCP server — a design editor that Claude can drive, with no npm dependencies.
 *
 *  - Speaks MCP over stdio (JSON-RPC, one message per line).
 *  - Serves the Canvi editor (editor/canvi.html) on http://127.0.0.1:<port> so you can open any design and edit it by hand.
 *  - Renders designs with a headless Chrome/Edge that is already installed (talks to it over the DevTools protocol).
 *  - Stores every design as <CANVI_DIR>/designs/<id>.canvi.json (default CANVI_DIR: ~/Canvi).
 *
 * Needs: Node 22+ and Google Chrome, Microsoft Edge or Chromium. Environment: CANVI_DIR, CANVI_PORT, CHROME_PATH.
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildPptx } from './pptx.mjs';
import { patternDataUrl, PATTERNS, applyBrand } from './extras.mjs';

const VERSION = '1.3.0';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const EDITOR_FILE = path.join(HERE, 'editor', 'canvi.html');
const ROOT = process.env.CANVI_DIR || path.join(os.homedir(), 'Canvi');
const DESIGNS = path.join(ROOT, 'designs');
const EXPORTS = path.join(ROOT, 'exports');
const TRASH = path.join(ROOT, 'trash');
const BRANDS = path.join(ROOT, 'brands.json');
const readBrands = async () => { try { return JSON.parse(await fsp.readFile(BRANDS, 'utf8')); } catch { return {}; } };
for (const d of [DESIGNS, EXPORTS, TRASH]) fs.mkdirSync(d, { recursive: true });

const log = (...a) => console.error('[canvi]', ...a);
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/;
const MAX_BODY = 60 * 1024 * 1024;

/* ------------------------------------------------------------------ files */
const slug = s => String(s || 'design').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'design';
const newId = name => `${slug(name)}-${crypto.randomBytes(2).toString('hex')}`;
const fileOf = id => { if (!ID_RE.test(id)) throw new Error(`Invalid design id "${id}".`); return path.join(DESIGNS, id + '.canvi.json'); };
async function readDesign(id) {
  const f = fileOf(id);
  let txt; try { txt = await fsp.readFile(f, 'utf8'); } catch { throw new Error(`Design "${id}" not found. Use list_designs to see the available ones.`); }
  const st = await fsp.stat(f); return { doc: JSON.parse(txt), rev: Math.floor(st.mtimeMs) };
}
async function writeDesign(id, doc) {
  const f = fileOf(id), tmp = f + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(doc), 'utf8'); await fsp.rename(tmp, f);
  return Math.floor((await fsp.stat(f)).mtimeMs);
}
async function listDesigns() {
  const out = [];
  for (const n of await fsp.readdir(DESIGNS)) {
    if (!n.endsWith('.canvi.json')) continue;
    const id = n.slice(0, -'.canvi.json'.length); if (!ID_RE.test(id)) continue;
    try { const f = path.join(DESIGNS, n), st = await fsp.stat(f), d = JSON.parse(await fsp.readFile(f, 'utf8'));
      out.push({ id, name: d.name, width: d.w, height: d.h, pages: d.pages?.length || 0, modified: st.mtime.toISOString() }); } catch { /* skip broken file */ }
  }
  return out.sort((a, b) => b.modified.localeCompare(a.modified));
}

/* ------------------------------------------------------------- doc helpers */
const uid = () => crypto.randomBytes(4).toString('hex');
const isHex = c => /^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(String(c || ''));
const IMG_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml' };
/** A local path (absolute, relative to the working folder, or file://) becomes a data URL so the design file is self-contained. */
function localImageToData(src) {
  let f = src;
  if (/^file:/i.test(f)) { try { f = fileURLToPath(f); } catch { /* keep as is */ } }
  f = path.resolve(f);
  const mime = IMG_MIME[path.extname(f).toLowerCase()];
  if (!fs.existsSync(f)) throw new Error(`Image file not found: ${f}. Use an https URL, a data: URL or the full path of a png/jpg/webp/gif/svg file.`);
  if (!mime) throw new Error(`Unsupported image type for ${f}. Use png, jpg, webp, gif or svg.`);
  const buf = fs.readFileSync(f);
  if (buf.length > 12 * 1024 * 1024) throw new Error(`Image ${f} is larger than 12 MB; shrink it first.`);
  return `data:${mime};base64,${buf.toString('base64')}`;
}
function normalizeElement(el, taken) {
  if (!el || typeof el !== 'object' || !el.type) throw new Error('Every element needs a "type" (shape, text, line, image, graphic, draw, table, chart).');
  const o = { x: 0, y: 0, w: 200, h: 100, rot: 0, opacity: 1, locked: false, hidden: false, gid: '', ...el };
  if (o.type === 'graphic' && el.h == null) o.h = o.w; // icons keep their aspect ratio; the render adjusts h to the icon's own proportions
  if (!o.id || taken.has(o.id)) o.id = uid();
  if (o.type === 'image' && typeof o.src === 'string' && o.src && !/^(https?:|data:|brand:)/i.test(o.src)) o.src = localImageToData(o.src);
  taken.add(o.id); return o;
}
function normalizeDoc(d) {
  if (!d || typeof d !== 'object') throw new Error('The design must be an object.');
  const out = { palette: [], ...d, name: d.name || 'Untitled', w: Math.round(+d.w || 1080), h: Math.round(+d.h || 1080) };
  if (!Array.isArray(out.pages) || !out.pages.length) out.pages = [{ bg: '#ffffff', elements: [] }];
  const taken = new Set();
  out.pages = out.pages.map(pg => ({ bg: '#ffffff', title: '', guides: { x: [], y: [] }, ...pg, id: pg.id || uid(), elements: (pg.elements || []).map(el => normalizeElement(el, taken)) }));
  return out;
}
const allElements = d => d.pages.flatMap((pg, pi) => pg.elements.map(el => ({ el, pi })));
/** Elements {type:"math", tex, size, color} become SVG images typeset with MathJax (loaded once in the renderer); tex stays on the element. */
async function mathToImages(d) {
  const items = allElements(d).filter(({ el }) => el.type === 'math' || (el.tex && el.type === 'image' && !el.src)).map(({ el }) => el);
  if (!items.length) return;
  const t = await getRenderer();
  const out = await serialized(() => evalIn(t.sessionId, `(async items => {
    if (!window.MathJax || !MathJax.tex2svg) { window.MathJax = { svg: { fontCache: 'none' }, startup: { typeset: false } }; await new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-svg.js'; s.onload = res; s.onerror = () => rej(new Error('MathJax did not load (no internet?).')); document.head.appendChild(s); }); await MathJax.startup.promise; }
    return items.map(it => { const svg = MathJax.tex2svg(it.tex, { display: true }).querySelector('svg'); if (svg.querySelector('[data-mjx-error]')) return { error: svg.querySelector('[data-mjx-error]').getAttribute('data-mjx-error') };
      const ex = it.size * 0.5, w = parseFloat(svg.getAttribute('width')) * ex, h = parseFloat(svg.getAttribute('height')) * ex; svg.setAttribute('width', w.toFixed(1)); svg.setAttribute('height', h.toFixed(1)); svg.removeAttribute('style');
      return { w, h, svg: new XMLSerializer().serializeToString(svg).replace(/currentColor/g, it.color) }; });
  })(${JSON.stringify(items.map(el => ({ tex: String(el.tex || ''), size: +el.size || 40, color: isHex(el.color) ? el.color : '#1b1d2a' })))})`));
  items.forEach((el, i) => {
    const r = out[i]; if (r.error) throw new Error(`Equation ${el.id}: ${r.error}`);
    const k = el.type === 'math' && el.w && el.w !== 200 ? el.w / r.w : 1; // 200 = default width when none was given
    Object.assign(el, { type: 'image', tex: String(el.tex), mathSize: +el.size || 40, mathColor: isHex(el.color) ? el.color : '#1b1d2a', src: `data:image/svg+xml;base64,${Buffer.from(r.svg).toString('base64')}`, w: Math.round(r.w * k), h: Math.round(r.h * k) });
    delete el.size; delete el.color;
  });
}
/** https images are downloaded into the design (data URL): the file stays self-contained and the canvas can be exported (a remote image without CORS would block it). */
async function embedRemoteImages(d) {
  const notes = [], brands = allElements(d).some(({ el }) => /^brand:/i.test(el.src || '')) ? await readBrands() : {};
  allElements(d).forEach(({ el }) => { if (/^brand:/i.test(el.src || '')) { const k = brands[el.src.slice(6)]; if (!k || !k.logo) throw new Error(`No logo saved in brand kit "${el.src.slice(6)}". See brand_kit.`); el.src = k.logo; } });
  await Promise.all(allElements(d).filter(({ el }) => el.type === 'image' && /^https?:/i.test(el.src || '')).map(async ({ el }) => {
    try {
      const r = await fetch(el.src, { headers: { 'User-Agent': `Canvi/${VERSION} (local design editor)` }, signal: AbortSignal.timeout(20000) });
      const type = (r.headers.get('content-type') || '').split(';')[0];
      if (!r.ok || !type.startsWith('image/')) throw new Error(`HTTP ${r.status} ${type}`);
      const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > 12 * 1024 * 1024) throw new Error('larger than 12 MB');
      el.src = `data:${type};base64,${buf.toString('base64')}`;
    } catch (e) { notes.push(`image ${el.id}: could not download ${el.src} (${e.message}); it may not export.`); }
  }));
  return notes;
}
function findEl(d, id) { const r = allElements(d).find(x => x.el.id === id); if (!r) throw new Error(`No element with id "${id}". Use read_design to see the ids.`); return r; }
function mergeInto(target, src) {
  for (const [k, v] of Object.entries(src)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) mergeInto(target[k], v);
    else target[k] = v;
  }
}
function applyOps(d, ops) {
  const notes = [], taken = new Set(allElements(d).map(x => x.el.id));
  const pageAt = i => { const pg = d.pages[i ?? 0]; if (!pg) throw new Error(`Page ${i} does not exist (the design has ${d.pages.length}; pages start at 0).`); return pg; };
  ops.forEach((op, n) => {
    const tag = `op ${n + 1} (${op.op})`;
    switch (op.op) {
      case 'rename': d.name = String(op.name); notes.push(`${tag}: renamed`); break;
      case 'replace_text': {
        if (typeof op.find !== 'string' || typeof op.replace !== 'string') throw new Error(`${tag}: "find" and "replace" are required strings.`);
        let count = 0; const sub = s => { if (typeof s !== 'string' || !s.includes(op.find)) return s; count += s.split(op.find).length - 1; return s.split(op.find).join(op.replace); };
        allElements(d).filter(x => op.page == null || x.pi === op.page).forEach(({ el }) => {
          if (op.id && el.id !== op.id) return;
          if (el.text != null) el.text = sub(el.text);
          if (el.type === 'table' && Array.isArray(el.cells)) el.cells = el.cells.map(r => (r || []).map(sub));
          if (el.type === 'chart') { el.title = sub(el.title); (el.data || []).forEach(p => { p.label = sub(p.label); }); }
        });
        if (!count) throw new Error(`${tag}: the text "${op.find}" was not found.`); notes.push(`${tag}: ${count} replacement(s)`); break;
      }
      case 'update_element': { const { el } = findEl(d, op.id); if (!op.set || typeof op.set !== 'object') throw new Error(`${tag}: "set" must be an object.`); mergeInto(el, op.set); notes.push(`${tag}: updated ${op.id}`); break; }
      case 'add_element': { const pg = pageAt(op.page); const el = normalizeElement(op.element, taken); const i = op.index == null ? pg.elements.length : Math.max(0, Math.min(pg.elements.length, op.index)); pg.elements.splice(i, 0, el); notes.push(`${tag}: added ${el.id}`); break; }
      case 'delete_element': { const { pi } = findEl(d, op.id); d.pages[pi].elements = d.pages[pi].elements.filter(e => e.id !== op.id); notes.push(`${tag}: deleted ${op.id}`); break; }
      case 'reorder': {
        const { el, pi } = findEl(d, op.id), arr = d.pages[pi].elements, i = arr.indexOf(el); arr.splice(i, 1);
        const j = op.to === 'front' ? arr.length : op.to === 'back' ? 0 : op.to === 'forward' ? Math.min(arr.length, i + 1) : op.to === 'backward' ? Math.max(0, i - 1) : null;
        if (j == null) throw new Error(`${tag}: "to" must be front, back, forward or backward.`); arr.splice(j, 0, el); notes.push(`${tag}: ${op.id} moved ${op.to}`); break;
      }
      case 'add_page': { const pg = normalizeDoc({ pages: [{ bg: op.bg, title: op.title, elements: op.elements || [] }] }).pages[0]; if (op.bg == null) pg.bg = d.pages[0]?.bg || '#ffffff'; const i = op.index == null ? d.pages.length : Math.max(0, Math.min(d.pages.length, op.index)); d.pages.splice(i, 0, pg); notes.push(`${tag}: page added at ${i}`); break; }
      case 'delete_page': { if (d.pages.length < 2) throw new Error(`${tag}: a design needs at least one page.`); pageAt(op.page); d.pages.splice(op.page, 1); notes.push(`${tag}: page ${op.page} deleted`); break; }
      case 'set_page': {
        const pg = pageAt(op.page); if (op.bg != null) pg.bg = op.bg; if (op.title != null) pg.title = op.title;
        if (op.pattern !== undefined) {
          const pid = `bg-pattern-${op.page ?? 0}`; pg.elements = pg.elements.filter(e => e.id !== pid);
          if (op.pattern) {
            const spec = typeof op.pattern === 'string' ? { kind: op.pattern } : op.pattern; if (!PATTERNS.includes(spec.kind)) throw new Error(`${tag}: pattern kind must be one of ${PATTERNS.join(', ')}.`);
            if (!spec.colors) spec.colors = [isHex(pg.bg) ? pg.bg : '#ffffff', ...(d.palette || []).filter(isHex).slice(1, 4)];
            pg.elements.unshift(normalizeElement({ id: pid, type: 'image', x: 0, y: 0, w: d.w, h: d.h, locked: true, pattern: spec, src: patternDataUrl(spec, d.w, d.h) }, taken));
          }
        }
        notes.push(`${tag}: page ${op.page ?? 0} updated`); break;
      }
      case 'resize_canvas': {
        const w = Math.round(+op.width), h = Math.round(+op.height); if (!(w > 0 && h > 0)) throw new Error(`${tag}: width and height must be positive.`);
        if (op.scale_content) { const fx = w / d.w, fy = h / d.h, fs_ = Math.min(fx, fy); allElements(d).forEach(({ el }) => { el.x *= fx; el.w *= fx; el.y *= fy; el.h *= fy; if (el.size) el.size *= fs_; if (el.strokeW) el.strokeW *= fs_; }); }
        d.w = w; d.h = h; allElements(d).forEach(({ el }) => { if (el.pattern) Object.assign(el, { x: 0, y: 0, w, h, src: patternDataUrl(el.pattern, w, h) }); }); notes.push(`${tag}: canvas ${w}x${h}`); break;
      }
      default: throw new Error(`${tag}: unknown operation. Valid: rename, replace_text, update_element, add_element, delete_element, reorder, add_page, delete_page, set_page, resize_canvas.`);
    }
  });
  return notes;
}

/* --------------------------------------------------------- headless browser */
function findBrowser() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const e = process.env, c = [];
  if (process.platform === 'win32') {
    for (const base of [e.PROGRAMFILES, e['PROGRAMFILES(X86)'], e.LOCALAPPDATA].filter(Boolean)) {
      c.push(path.join(base, 'Google/Chrome/Application/chrome.exe'), path.join(base, 'Microsoft/Edge/Application/msedge.exe'), path.join(base, 'Chromium/Application/chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    c.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    for (const n of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
      try { const p = execFileSync('which', [n], { encoding: 'utf8' }).trim(); if (p) c.push(p); } catch { /* not installed */ }
    }
  }
  return c.find(p => fs.existsSync(p)) || null;
}

let browser = null; // { child, dir, ws, nextId, pending, renderer }
const sleep = ms => new Promise(r => setTimeout(r, ms));
function cdpSend(method, params = {}, sessionId) {
  const b = browser; if (!b) throw new Error('Browser is not running.');
  const id = b.nextId++;
  return new Promise((resolve, reject) => {
    b.pending.set(id, { resolve, reject, method });
    b.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}
async function startBrowser() {
  const exe = findBrowser();
  if (!exe) throw new Error('Could not find Chrome, Edge or Chromium. Install one of them or set CHROME_PATH to its executable.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvi-browser-'));
  const args = ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--hide-scrollbars', '--mute-audio', '--disable-gpu', 'about:blank'];
  if (typeof process.getuid === 'function' && process.getuid() === 0) args.push('--no-sandbox');
  const child = spawn(exe, args, { stdio: 'ignore', windowsHide: true });
  let port = 0, wsPath = '';
  for (let i = 0; i < 100 && !port; i++) {
    await sleep(150);
    try { const [p, w] = fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n'); port = +p; wsPath = w; } catch { /* not yet */ }
  }
  if (!port) { child.kill(); throw new Error('The browser did not start in time.'); }
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('Could not connect to the browser.')); });
  const b = { child, dir, ws, nextId: 1, pending: new Map(), renderer: null };
  browser = b;
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data); const p = m.id && b.pending.get(m.id); if (!p) return;
    b.pending.delete(m.id); m.error ? p.reject(new Error(`${p.method}: ${m.error.message}`)) : p.resolve(m.result);
  };
  const dead = () => { if (browser === b) browser = null; for (const p of b.pending.values()) p.reject(new Error('The browser closed.')); b.pending.clear(); };
  ws.onclose = dead; child.on('exit', dead);
}
async function getBrowser() { if (!browser) await startBrowser(); return browser; }
function stopBrowser() {
  const b = browser; browser = null; if (!b) return;
  try { b.ws.close(); } catch { /* closed */ } try { b.child.kill(); } catch { /* gone */ }
  setTimeout(() => fs.rm(b.dir, { recursive: true, force: true }, () => {}), 1500);
}
async function openTarget(url) {
  const { targetId } = await cdpSend('Target.createTarget', { url });
  const { sessionId } = await cdpSend('Target.attachToTarget', { targetId, flatten: true });
  return { targetId, sessionId };
}
async function evalIn(sessionId, expression) {
  const r = await cdpSend('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'Script error in the page.');
  return r.result.value;
}
async function getRenderer() {
  await getBrowser(); const b = browser;
  if (b.renderer) return b.renderer;
  const t = await openTarget(`http://127.0.0.1:${PORT}/editor.html?render=1`);
  for (let i = 0; i < 100; i++) {
    try { if (await evalIn(t.sessionId, `document.readyState === 'complete' && typeof pageToDataUrl === 'function' && typeof migrate === 'function'`)) break; } catch { /* loading */ }
    await sleep(150);
  }
  b.renderer = t; return t;
}

let queue = Promise.resolve();
const serialized = fn => { const run = queue.then(fn, fn); queue = run.catch(() => {}); return run; };

const RENDER_FN = `async (d, opts) => {
  d.pages.forEach(pg => pg.elements.forEach(el => { if (el.type === 'graphic' && !el.path && el.icon) { const g = GRAPHICS.find(x => x[0].toLowerCase() === String(el.icon).toLowerCase()); if (g) el.path = g[1]; } }));
  const iconErrors = {}, svgs = {};
  await Promise.all(d.pages.flatMap(pg => pg.elements.filter(el => el.type === 'graphic' && !el.svg && !el.path && String(el.icon || '').includes(':'))
    .map(el => fetchIconify(el.icon).then(r => { Object.assign(el, r); if (!el.h || el.h === el.w) el.h = Math.round(el.w * r.svgH / r.svgW); svgs[el.id] = { ...r, h: el.h }; }, e => { iconErrors[el.id] = e.message; }))));
  migrate(d); doc = d; pageIdx = 0; sel = []; editing = null;
  const jobs = [];
  const loadImg = src => new Promise(res => { let im = imgCache.get(src); if (!im) { im = new Image(); imgCache.set(src, im); im.src = src; } if (im.complete) res(); else { im.addEventListener('load', res); im.addEventListener('error', res); } });
  d.pages.forEach(pg => pg.elements.forEach(el => {
    if (el.font) { const w = el.weight || 400; jobs.push(fontReady(el.font, w, el.italic, String(el.text || '') || 'a')); if (el.type === 'table') jobs.push(fontReady(el.font, 700)); }
    if (el.type === 'image' && el.src) jobs.push(loadImg(el.src));
    if (el.type === 'graphic' && el.svg) jobs.push(loadImg(iconSrc(el)));
  }));
  await Promise.all(jobs.map(p => Promise.resolve(p).catch(() => {})));
  await document.fonts.ready;
  const idx = opts.pages === 'all' ? d.pages.map((_, i) => i) : [opts.pages];
  const urls = idx.map(i => opts.fmt === 'svg' ? pageToSvg(d.pages[i], { fonts: opts.fonts !== false }) : pageToDataUrl(d.pages[i], opts.scale, opts.fmt));
  const sel_ = idx.map(i => d.pages[i]), fontLinks = opts.fmt === 'svg' ? fontLinksOf(sel_) : [], fontSpecs = opts.fmt === 'svg' ? fontSpecsOf(sel_) : [];
  const heights = {}, paths = {}, loaded = new Set([...document.fonts].filter(f => f.status === 'loaded').map(f => f.family.replace(/["']/g, ''))), missingFonts = [...new Set(d.pages.flatMap(pg => pg.elements.filter(el => el.font && !loaded.has(el.font)).map(el => el.font)))];
  d.pages.forEach(pg => pg.elements.forEach(el => { if (el.type === 'text') heights[el.id] = Math.round(el.h); if (el.type === 'graphic' && el.icon && !el.svg) paths[el.id] = el.path; }));
  return { urls, heights, paths, svgs, iconErrors, missingFonts, pageIndexes: idx, fontLinks, fontSpecs };
}`;

/** Renders a design. Returns data URLs plus the measured height of each text box (text height is automatic). */
function render(doc, { scale = 1, pages = 'all', fmt = 'png', fonts = true } = {}) {
  return serialized(async () => {
    const t = await getRenderer();
    const copy = JSON.parse(JSON.stringify(doc));
    return evalIn(t.sessionId, `(${RENDER_FN})(${JSON.stringify(copy)}, ${JSON.stringify({ scale, pages, fmt, fonts })})`);
  });
}
const renderNotes = new WeakMap();
function applyMeasured(doc, r) {
  for (const { el } of allElements(doc)) { if (r.heights[el.id] != null) el.h = r.heights[el.id]; if (r.paths[el.id] && !el.path) el.path = r.paths[el.id]; if (r.svgs?.[el.id] && !el.svg) Object.assign(el, r.svgs[el.id]); }
  const warn = [...Object.entries(r.iconErrors || {}).map(([id, m]) => `icon ${id}: ${m}`), ...(r.missingFonts || []).map(f => `font "${f}" did not load (not in Google Fonts/Fontsource, or no internet); a fallback font was used. Use search_assets kind=fonts.`)];
  renderNotes.set(doc, warn.length ? `\nWarnings:\n- ${warn.join('\n- ')}` : '');
}
const notesOf = doc => renderNotes.get(doc) || '';
const dataB64 = u => u.slice(u.indexOf(',') + 1);
const previewScale = d => Math.min(1, 900 / Math.max(d.w, d.h));

/** Text of a page as boxes (text elements and shapes with text), for the PDF text layer and the PPTX export. */
function textBoxes(doc, pi) {
  return doc.pages[pi].elements.filter(el => !el.hidden && typeof el.text === 'string' && el.text.trim() && (el.type === 'text' || el.type === 'shape')).map(el => ({
    id: el.id, type: el.type, x: +el.x || 0, y: +el.y || 0, w: +el.w || 100, h: +el.h || 40, rot: +el.rot || 0, text: el.upper ? el.text.toUpperCase() : el.text,
    font: el.font || 'Inter', size: +el.size || (el.type === 'shape' ? 28 : 32), weight: +el.weight || (el.type === 'shape' ? 600 : 400), italic: !!el.italic,
    color: typeof el.color === 'string' ? el.color : (el.type === 'shape' ? '#ffffff' : '#1b1d2a'), align: el.align || (el.type === 'shape' ? 'center' : 'left'), lineHeight: +el.lineHeight || 1.25 }));
}
/** PDF with one page per image. textLayers[i] (optional) are the text boxes of that page, laid over the image as invisible real text so the PDF can be searched and copied. */
function toPdf(urls, w, h, textLayers = []) {
  return serialized(async () => {
    await getBrowser();
    const layer = boxes => (boxes || []).map(b => `<div style="position:absolute;left:${b.x}px;top:${b.y}px;width:${b.w}px;${b.type === 'shape' ? `height:${b.h}px;display:flex;align-items:center;justify-content:center;` : ''}font:${b.italic ? 'italic ' : ''}${b.weight} ${b.size}px/${b.lineHeight} ${JSON.stringify(b.font).replace(/"/g, "'")},sans-serif;text-align:${b.align};white-space:pre-wrap;overflow-wrap:break-word;transform:rotate(${b.rot}deg);color:transparent">${esc(b.text)}</div>`).join('');
    const html = `<!doctype html><meta charset="utf-8"><style>@page{size:${w}px ${h}px;margin:0}*{margin:0}body{background:#fff}.pg{position:relative;width:${w}px;height:${h}px;overflow:hidden;break-after:page}.pg:last-child{break-after:auto}.pg img{display:block;width:${w}px;height:${h}px}</style>${urls.map((u, i) => `<div class="pg"><img src="${u}">${layer(textLayers[i])}</div>`).join('')}`;
    const t = await openTarget('about:blank');
    try {
      await evalIn(t.sessionId, `document.open(); document.write(${JSON.stringify(html)}); document.close(); Promise.all([...document.images].map(i => i.decode().catch(() => {}))).then(() => true)`);
      const r = await cdpSend('Page.printToPDF', { paperWidth: w / 96, paperHeight: h / 96, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0, printBackground: true, preferCSSPageSize: true }, t.sessionId);
      return Buffer.from(r.data, 'base64');
    } finally { cdpSend('Target.closeTarget', { targetId: t.targetId }).catch(() => {}); }
  });
}

/** PDF vectorial: cada página es un SVG (formas como vectores, texto como texto seleccionable) que Chrome imprime con las mismas fuentes. */
function toVectorPdf(svgs, w, h, fontLinks, fontSpecs) {
  return serialized(async () => {
    await getBrowser();
    const html = `<!doctype html><meta charset="utf-8">${fontLinks.map(u => `<link rel="stylesheet" href="${u.replace(/"/g, '&quot;')}">`).join('')}<style>@page{size:${w}px ${h}px;margin:0}*{margin:0;padding:0}html,body{background:#fff}.pg{width:${w}px;height:${h}px;overflow:hidden;break-after:page;position:relative}.pg:last-child{break-after:auto}.pg>svg{display:block;width:${w}px;height:${h}px}</style>${svgs.map(s => `<div class="pg">${s}</div>`).join('')}`;
    const t = await openTarget('about:blank');
    try {
      await evalIn(t.sessionId, `(async () => { document.open(); document.write(${JSON.stringify(html)}); document.close();
        await Promise.all([...document.querySelectorAll('link[rel=stylesheet]')].map(l => l.sheet ? 0 : new Promise(r => { l.onload = l.onerror = r; setTimeout(r, 8000); })));
        await Promise.all(${JSON.stringify(fontSpecs)}.map(([f, wt, it]) => document.fonts.load((it ? 'italic ' : '') + wt + ' 20px "' + f + '"').catch(() => {})));
        await Promise.all([...document.querySelectorAll('image')].map(im => new Promise(r => { const i = new Image(); i.onload = i.onerror = r; i.src = im.getAttribute('href'); })));
        await document.fonts.ready; await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); return true; })()`);
      const r = await cdpSend('Page.printToPDF', { paperWidth: w / 96, paperHeight: h / 96, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0, printBackground: true, preferCSSPageSize: true }, t.sessionId);
      return Buffer.from(r.data, 'base64');
    } finally { cdpSend('Target.closeTarget', { targetId: t.targetId }).catch(() => {}); }
  });
}

/** Runs the design review in the renderer and formats it. */
async function auditText(doc, formal = true, max = 80) {
  const t = await getRenderer();
  const r = await serialized(() => evalIn(t.sessionId, `(async () => { const d = ${JSON.stringify(doc)}; migrate(d); const fs_ = new Set(); d.pages.forEach(pg => pg.elements.forEach(el => { if (el.font) fs_.add(el.font); })); await Promise.all([...fs_].flatMap(f => [400, 600, 700].map(w => fontReady(f, w)))); await document.fonts.ready; return auditDesign(d, { formal: ${formal ? 'true' : 'false'} }); })()`));
  const order = { error: 0, warn: 1, info: 2 };
  const lines = r.findings.slice().sort((x, y) => x.page - y.page || order[x.severity] - order[y.severity]).slice(0, max).map(f => `p${f.page + 1} ${f.severity.toUpperCase()} ${f.rule}${f.id ? ' [' + f.id + ']' : ''}: ${f.message}`);
  return `Score ${r.score}/100: ${r.errors} errors, ${r.warnings} warnings, ${r.infos} suggestions.\n${lines.length ? lines.join('\n') : 'Nothing to fix.'}${r.findings.length > max ? `\n(+${r.findings.length - max} more)` : ''}`;
}

const SCALED_PROPS = ['size', 'strokeW', 'radius', 'pad', 'letterSpacing'];
const scaleProps = (el, k) => { SCALED_PROPS.forEach(p => { if (typeof el[p] === 'number') el[p] *= k; }); if (Array.isArray(el.colW)) el.colW = el.colW.map(v => (typeof v === 'number' ? v * k : v)); };
const boxOf = els => { const x0 = Math.min(...els.map(e => e.x)), y0 = Math.min(...els.map(e => e.y)), x1 = Math.max(...els.map(e => e.x + e.w)), y1 = Math.max(...els.map(e => e.y + e.h)); return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 }; };
/** Blocks of a page: add_visual groups, then anything inside a larger shape or image joins it. */
function blocksOf(E, d) {
  const full = e => e.x <= d.w * .01 && e.x + e.w >= d.w * .99;
  const unitOf = new Map(), units = [];
  E.forEach(e => { if (e.gid) { let u = units.find(u => u.gid === e.gid); if (!u) units.push(u = { gid: e.gid, els: [] }); u.els.push(e); unitOf.set(e, u); } });
  const inside = (a, b) => a !== b && a.x >= b.x - 1 && a.y >= b.y - 1 && a.x + a.w <= b.x + b.w + 1 && a.y + a.h <= b.y + b.h + 1 && b.w * b.h > a.w * a.h;
  E.filter(e => !unitOf.has(e)).forEach(e => {
    const host = E.filter(b => ['shape', 'image'].includes(b.type) && !full(b) && inside(e, b)).sort((a, b) => a.w * a.h - b.w * b.h)[0];
    if (host) { let u = unitOf.get(host); if (!u) { units.push(u = { els: [host] }); unitOf.set(host, u); } u.els.push(e); unitOf.set(e, u); }
    else if (!unitOf.has(e)) { const u = { els: [e] }; units.push(u); unitOf.set(e, u); }
  });
  units.forEach(u => { u.box = boxOf(u.els); });
  return units;
}
const moveBlock = (u, nx, ny, k) => u.els.forEach(e => { e.x = nx + (e.x - u.box.x0) * k; e.y = ny + (e.y - u.box.y0) * k; e.w *= k; e.h *= k; scaleProps(e, k); });

/* Landscape to portrait: the page is read top to bottom and laid out again in one column at a readable size.
   Side-by-side columns are stacked (left first), wide text, tables and charts take the full width, the header stays
   on top and the footer at the bottom (what people expect from Canva's resize). Returns false for an empty page. */
function stackColumns(pg, d, W, H) {
  const full = e => e.x <= d.w * .01 && e.x + e.w >= d.w * .99, fullV = e => e.y <= d.h * .01 && e.y + e.h >= d.h * .99;
  const E = pg.elements.filter(e => !e.hidden && !(full(e) && fullV(e) && !e.rot));
  const divider = e => !e.gid && ((e.type === 'line' && Math.abs(Math.abs(((e.rot || 0) % 180)) - 90) < 2 && e.w > d.h * .3) || (e.type === 'shape' && e.w <= 8 && e.h > d.h * .3));
  const dividers = E.filter(divider), units = blocksOf(E.filter(e => !divider(e)), d);
  if (!units.length) return false;
  const header = units.filter(u => u.box.y1 <= d.h * .12), footer = units.filter(u => !header.includes(u) && u.box.y0 >= d.h * .85), body = units.filter(u => !header.includes(u) && !footer.includes(u));
  // reading order: horizontal bands (blocks whose heights overlap); inside a band, columns left to right
  const bands = []; body.slice().sort((a, b) => a.box.y0 - b.box.y0).forEach(u => {
    const bd = bands.find(b => Math.min(b.y1, u.box.y1) - Math.max(b.y0, u.box.y0) > Math.min(b.y1 - b.y0, u.box.h) * .25);
    if (bd) { bd.units.push(u); bd.y0 = Math.min(bd.y0, u.box.y0); bd.y1 = Math.max(bd.y1, u.box.y1); } else bands.push({ units: [u], y0: u.box.y0, y1: u.box.y1 });
  });
  const items = []; // each item: a column of blocks, placed as one piece
  bands.sort((a, b) => a.y0 - b.y0).forEach((bd, bi) => {
    const cols = []; bd.units.slice().sort((a, b) => a.box.x0 - b.box.x0).forEach(u => {
      const c = cols.find(c => Math.min(c.x1, u.box.x1) - Math.max(c.x0, u.box.x0) > Math.min(c.x1 - c.x0, u.box.w) * .3);
      if (c) { c.units.push(u); c.x0 = Math.min(c.x0, u.box.x0); c.x1 = Math.max(c.x1, u.box.x1); } else cols.push({ units: [u], x0: u.box.x0, x1: u.box.x1 });
    });
    cols.forEach((c, i) => { c.units.sort((a, b) => a.box.y0 - b.box.y0); items.push({ units: c.units, box: boxOf(c.units.flatMap(u => u.els)), split: i < cols.length - 1 }); });
  });
  const mx = Math.round(W * .08), my = Math.round(H * .05), Wc = W - 2 * mx, gap = Math.round(H * .03);
  const kOf = w => Math.min(1, Wc / w), soft = k => Math.min(1, Math.max(.75, k));
  const only = u => (u.els.length === 1 ? u.els[0] : null);
  const vspecOf = u => { const v = u.els[0] && u.els[0].vspec; if (!v || !u.els[0].gid || u.els.length !== v.n || u.els.some(e => e.gid !== u.els[0].gid)) return null; return u.els.filter(e => e.text != null).map(e => e.text).join('|') === v.sig ? v : null; };
  const heightOf = (u, f = 1) => { const e = only(u), k = kOf(u.box.w); if (vspecOf(u)) return Math.min(u.box.h * Math.max(soft(k), Wc / u.box.w * .8) * f, H * .6); if (e && (e.type === 'text' || e.type === 'table')) return u.box.h * soft(k) * f * (e.type === 'text' ? Math.min(3, Math.max(1, Math.ceil(u.box.w * soft(k) * f / Wc * Math.max(1, Math.round(u.box.h / ((e.size || 20) * (e.lineHeight || 1.2))))) / Math.max(1, Math.round(u.box.h / ((e.size || 20) * (e.lineHeight || 1.2)))))) : 1) * 1.08; if (e && e.type === 'chart') return Math.min(e.h, Wc * e.h / e.w) * f; return u.box.h * Math.min(Wc / u.box.w, k * f); };
  const rebuild = pg._rebuild = [];
  const place = (u, y, f = 1) => {
    const e = only(u), k = kOf(u.box.w), h = heightOf(u, f);
    if (vspecOf(u)) { moveBlock(u, mx, y, Math.min(Wc / u.box.w, h / u.box.h)); rebuild.push({ gid: u.els[0].gid, x: mx, y, w: Wc, h }); return h; }
    if (e && (e.type === 'text' || e.type === 'table')) { const k2 = soft(k) * f; e.x = mx; e.y = y; e.w = Wc; scaleProps(e, k2); e.h = h; return h; }
    if (e && e.type === 'chart') { e.x = mx; e.y = y; e.w = Wc; e.h = h; scaleProps(e, soft(k)); return h; }
    if (e && (e.type === 'line' || (e.type === 'shape' && e.h <= 8))) { const wasFull = full(e); e.x = wasFull ? 0 : mx; e.w = wasFull ? W : Math.min(Wc, e.w * k); e.y = y; scaleProps(e, k); return e.h; }
    const kf = Math.min(Wc / u.box.w, k * f); moveBlock(u, mx + Math.max(0, (Wc - u.box.w * kf) / 2) * (e && (e.type === 'image' || e.type === 'graphic') ? 1 : 0), y, kf); return u.box.h * kf;
  };
  let y = my; header.sort((a, b) => a.box.y0 - b.box.y0).forEach(u => { y += place(u, y) + gap * .5; });
  const headEnd = y + gap * .5;
  // footer from the bottom up; items that shared a line keep sharing it (page number next to the footer text)
  let fy = H - my; const rows = [];
  footer.sort((a, b) => b.box.y0 - a.box.y0).forEach(u => { const l = rows.find(l => Math.abs(l.y - u.box.y0) < 12); if (l) l.units.push(u); else rows.push({ y: u.box.y0, units: [u] }); });
  rows.forEach(l => {
    const k = soft(kOf(Math.max(...l.units.map(u => u.box.w)))), h = Math.max(...l.units.map(u => u.box.h)) * k; fy -= h;
    if (l.units.length === 1) place(l.units[0], fy);
    else { const left = Math.min(...l.units.map(v => v.box.x0)); l.units.forEach(u => { const right = u.box.x0 > d.w * .5 && u.box.x1 >= d.w * .85; moveBlock(u, right ? W - mx - u.box.w * k : mx + (u.box.x0 - left) * Math.min(k, Wc / d.w), fy, k); if (!right && u.els.length === 1 && u.els[0].type === 'text') u.els[0].w = Math.min(u.els[0].w, Wc * .78); }); }
    fy -= gap * .4;
  });
  const gaps = it => it.units.length - 1, inner = gap * .5;
  const room = fy - headEnd - gap, base = items.reduce((a, it) => a + gaps(it) * inner, 0) + gap * Math.max(0, items.length - 1), need = items.reduce((a, it) => a + it.units.reduce((b, u) => b + heightOf(u), 0), 0);
  const f = Math.min(1.35, Math.max(.5, (room - base) / Math.max(1, need)));
  let cy = headEnd + Math.max(0, (room - need * f - base) / 3);
  items.forEach((it, i) => {
    it.units.forEach((u, j) => { cy += place(u, cy, f) + (j < it.units.length - 1 ? inner : 0); });
    if (i < items.length - 1) {
      const dv = it.split ? dividers.shift() : null;
      if (dv) { dv.rot = 0; if (dv.type === 'shape') { const t = dv.w; dv.w = Wc; dv.h = t; } else dv.w = Wc; dv.x = mx; dv.y = cy + gap * .5 - (dv.h || 0) / 2; }
      cy += gap;
    }
  });
  dividers.forEach(dv => { dv.hidden = true; });
  return true;
}

/* Magic resize. "smart": side-by-side columns are stacked when a landscape page becomes portrait; otherwise every block
   (an add_visual group, or an element with what sits inside it) keeps its relative place and is scaled uniformly, so nothing
   is distorted and the new format is filled. Full-bleed backgrounds and bands stretch to the new edges.
   "fit": the whole page is scaled uniformly and centred. */
function relayout(d, W, H, mode = 'smart') {
  const sx = W / d.w, sy = H / d.h, s = Math.min(sx, sy), ox = (W - d.w * s) / 2, oy = (H - d.h * s) / 2;
  const toPortrait = (W / H) / (d.w / d.h) < .6;
  for (const pg of d.pages) {
    const E = pg.elements, full = e => e.x <= d.w * .01 && e.x + e.w >= d.w * .99, fullV = e => e.y <= d.h * .01 && e.y + e.h >= d.h * .99;
    if (mode === 'fit') { E.forEach(e => { if (full(e) && fullV(e) && !e.rot) { e.x = 0; e.y = 0; e.w = W; e.h = H; } else { e.x = e.x * s + ox; e.y = e.y * s + oy; e.w *= s; e.h *= s; } scaleProps(e, s); }); continue; }
    const bg = E.filter(e => !e.rot && full(e) && fullV(e));
    if (mode === 'smart' && toPortrait && stackColumns(pg, d, W, H)) { bg.forEach(e => { e.x = 0; e.y = 0; e.w = W; e.h = H; }); continue; }
    bg.forEach(e => { e.x = 0; e.y = 0; e.w = W; e.h = H; scaleProps(e, s); });
    blocksOf(E.filter(e => !bg.includes(e)), d).forEach(u => {
      const { x0, y0, x1, y1, w: bw, h: bh } = u.box, band = x0 <= d.w * .01 && x1 >= d.w * .99, col = y0 <= d.h * .01 && y1 >= d.h * .99;
      let nx = (x0 + bw / 2) * sx - bw * s / 2, ny = (y0 + bh / 2) * sy - bh * s / 2;
      nx = Math.min(Math.max(nx, 0), Math.max(0, W - bw * s)); ny = Math.min(Math.max(ny, 0), Math.max(0, H - bh * s));
      moveBlock(u, nx, ny, s);
      if (u.els.length === 1) { const e = u.els[0]; if (band) { e.x = 0; e.w = W; } if (col) { e.y = 0; e.h = H; } }
    });
  }
  d.w = W; d.h = H; return d;
}

/* ---------------------------------------------------------------- http */
let PORT = 0;
const sendJson = (res, code, obj, extra = {}) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra }); res.end(b); };
const readBody = req => new Promise((resolve, reject) => {
  const chunks = []; let n = 0;
  req.on('data', c => { n += c.length; if (n > MAX_BODY) { reject(new Error('Body too large')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))); req.on('error', reject);
});
const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#5b4de8"/><path d="M44 21a15 15 0 1 0 0 22" fill="none" stroke="#fff" stroke-width="8" stroke-linecap="round"/></svg>';
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const server = http.createServer(async (req, res) => {
  try {
    if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(req.headers.host || '')) { res.writeHead(403); return res.end('Forbidden'); }
    const url = new URL(req.url, 'http://127.0.0.1'); const p = url.pathname;
    if (req.method === 'GET' && (p === '/favicon.ico' || p === '/icon.svg')) { res.writeHead(200, { 'Content-Type': 'image/svg+xml' }); return res.end(ICON_SVG); }
    if (req.method === 'GET' && p === '/') { res.writeHead(302, { Location: '/editor.html' }); return res.end(); }
    if (req.method === 'GET' && (p === '/editor.html' || p === '/canvi.html')) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(await fsp.readFile(EDITOR_FILE)); }
    if (p === '/api/designs' && req.method === 'GET') return sendJson(res, 200, await listDesigns());
    const isJson = () => String(req.headers['content-type'] || '').startsWith('application/json');
    // New design made from the editor's home screen, saved in the designs folder so Claude sees it too.
    if (p === '/api/designs' && req.method === 'POST') {
      if (!isJson()) { res.writeHead(415); return res.end('JSON only'); }
      const doc = normalizeDoc(JSON.parse(await readBody(req))); delete doc.__rev;
      const id = newId(doc.name); await writeDesign(id, doc); return sendJson(res, 201, { id });
    }
    const dup = p.match(/^\/api\/designs\/([^/]+)\/duplicate$/);
    if (dup && req.method === 'POST') {
      if (!isJson()) { res.writeHead(415); return res.end('JSON only'); } // forces a CORS preflight, so other sites cannot trigger it
      const { doc } = await readDesign(decodeURIComponent(dup[1])); doc.name = `${doc.name} (copia)`;
      const id = newId(doc.name); await writeDesign(id, doc); return sendJson(res, 201, { id });
    }
    const m = p.match(/^\/api\/designs\/([^/]+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (req.method === 'DELETE') { await readDesign(id); await fsp.rename(fileOf(id), path.join(TRASH, path.basename(fileOf(id)))); return sendJson(res, 200, { trashed: id }); }
      if (req.method === 'GET') {
        const { doc, rev } = await readDesign(id);
        return url.searchParams.has('rev') ? sendJson(res, 200, { rev }) : sendJson(res, 200, { ...doc, __rev: rev });
      }
      if (req.method === 'PUT') {
        if (!isJson()) { res.writeHead(415); return res.end('JSON only'); }
        const doc = normalizeDoc(JSON.parse(await readBody(req))); delete doc.__rev;
        return sendJson(res, 200, { rev: await writeDesign(id, doc) });
      }
    }
    res.writeHead(404); res.end('Not found');
  } catch (e) { sendJson(res, e.message?.includes('not found') ? 404 : 400, { error: String(e.message || e) }); }
});
async function listen() {
  const want = +process.env.CANVI_PORT || 8787;
  for (let p = want; p < want + 30; p++) {
    const ok = await new Promise(r => { server.once('error', () => r(false)); server.listen(p, '127.0.0.1', () => r(true)); });
    if (ok) { PORT = p; server.removeAllListeners('error'); return; }
  }
  throw new Error('No free port for the Canvi editor.');
}
const editorUrl = id => `http://127.0.0.1:${PORT}/editor.html?design=${encodeURIComponent(id)}`;
function openInBrowser(url) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url.replace(/&/g, '^&')], { stdio: 'ignore', detached: true, windowsHide: true }).unref();
    else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
    return true;
  } catch { return false; }
}

/* ----------------------------------------------------------------- tools */
const text = s => ({ type: 'text', text: s });
const image = url => ({ type: 'image', data: dataB64(url), mimeType: url.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png' });
const json = o => text(JSON.stringify(o, null, 1));
const PAGES_PROP = { type: 'array', description: 'Pages in order. Each: {bg (hex or gradient {type:"linear"|"radial",angle,stops:[hex,...]}), title?, elements:[...]}.', items: { type: 'object' } };

async function previewOf(doc, page = 0) {
  const r = await render(doc, { scale: previewScale(doc), pages: Math.min(page, doc.pages.length - 1), fmt: 'jpeg' });
  applyMeasured(doc, r); return r.urls[0];
}
function summarize(doc) {
  return doc.pages.map((pg, i) => ({ page: i, bg: pg.bg, title: pg.title || undefined,
    elements: pg.elements.map(el => ({ id: el.id, type: el.type, x: Math.round(el.x), y: Math.round(el.y), w: Math.round(el.w), h: Math.round(el.h),
      ...(el.type === 'text' ? { text: el.text, font: el.font, size: el.size } : {}), ...(el.type === 'shape' && el.text ? { text: el.text } : {}) })) }));
}
const stripImages = doc => JSON.parse(JSON.stringify(doc, (k, v) => (k === 'src' && typeof v === 'string' && v.startsWith('data:') ? `<embedded image, ${Math.round(v.length / 1024)} KB>` : v)));

const TOOLS = [
  {
    name: 'get_schema',
    description: 'Read this first when creating or editing designs. Returns the design format: element types with all their properties and defaults, the font list, canvas presets, shapes, icons, text effects and ready-made templates. Coordinates are pixels from the top-left of the canvas; text height is automatic (measured on render).',
    inputSchema: { type: 'object', properties: {} },
    async run() {
      const t = await getRenderer();
      const s = await serialized(() => evalIn(t.sessionId, `({ defaults: DEFAULTS, presets: PRESETS, fonts: FONTS, shapes: SHAPES.map(s => s[0]), icons: GRAPHICS.map(g => g[0]), textEffects: FX_KINDS.map(f => f[0]), templates: TEMPLATES.map(t => ({ id: t.id, name: t.name, category: t.cat, width: t.w, height: t.h })), visuals: Object.fromEntries(Object.entries(VISUAL_KINDS).map(([k, v]) => [k, { name: v.name, items: v.min + '-' + v.max, use: v.hint }])), visualThemes: Object.fromEntries(Object.entries(VTHEMES).map(([k, v]) => [k, { name: v.name, headFont: v.head, bodyFont: v.body, accent: v.accent, accent2: v.accent2, background: v.bg, ink: v.ink }])) })`));
      return [text(`Design = {name, w, h, palette:[hex...], pages:[{bg, title?, elements:[...]}]}. Elements are drawn in array order (last = on top). Common element props: id (optional, give readable ids like "title" so you can edit them later), type, x, y, w, h, rot (degrees), opacity (0-1), locked, hidden.
Types: shape (rect, rrect, ellipse, triangle, diamond, pentagon, hexagon, star, heart, arrowblock, plus, parallelogram, semicircle, bubble, arch, blob; "fill" and "color" accept a hex string or a gradient object; optional "text" inside the shape), text (text, font, size, weight, italic, align, color, lineHeight, letterSpacing, fx, fill = background box, h is ignored), line, image (src = https URL, data: URL or the path of a local png/jpg/webp/gif/svg file; all are embedded in the design; credit = attribution text of a photo found with search_assets kind=photos, which audit_design checks is visible), graphic (icon: one of the built-in icon names below, or any Iconify icon as "prefix:name" such as "lucide:microscope" or "healthicons:dna" found with search_assets; fill colours it; give w and the height follows the icon), table (rows, cols, cells[row][col]; style: grid|clean|booktabs, colW:[relative widths], align:[left|right|center per column], long cell text wraps and numeric columns right-align), chart (kind: column|bar|line|area|pie|donut, data:[{label,value}], colors, title, highlight: label or index of the one mark to emphasise while the others turn gray, decimals, unit such as ' %', locale default 'es' so 7.3 prints as 7,3, centerText/centerSub inside a donut), draw (free hand), math (an equation: tex = LaTeX such as "\\Delta G = \\Delta H - T\\Delta S", size = text size in px (default 40), color; it is typeset with MathJax and stored as an image that keeps its tex; to change it, replace the element with a new math one). For schemes, processes, comparisons and timelines do not draw boxes by hand: call add_visual, which lays out ready-made editable diagrams (see the visuals and visualThemes below). Before delivering a deck call audit_design. Fonts: the list below loads at once; any other Google Fonts or Fontsource family also works by its exact name (find it with search_assets kind=fonts), loaded from the internet on first use. Use the defaults below for the full property list of each type.`),
        json(s)];
    },
  },
  {
    name: 'create_design',
    description: 'Create a new design and return a preview image. Give either width/height, a preset id, or a template id (see get_schema), plus the pages with their elements. Returns the design id, the editor link (the person can open it and edit by hand) and the measured height of every text box so you can check for overflow or overlap. Check the preview and fix problems with edit_design.',
    inputSchema: { type: 'object', properties: {
      name: { type: 'string' }, width: { type: 'number' }, height: { type: 'number' }, preset: { type: 'string', description: 'Preset id such as ig, story, slide, a4v, a4h, poster.' },
      template: { type: 'string', description: 'Template id to start from (pages are ignored when given unless you also pass pages).' }, brand: { type: 'string', description: 'Brand kit name saved with brand_kit (default: the kit named "default" when it exists; "none" to skip). Fills the palette and the fonts the elements leave unset.' }, palette: { type: 'array', items: { type: 'string' } }, pages: PAGES_PROP } },
    async run(a) {
      let doc;
      if (a.template) {
        const t = await getRenderer();
        const tpl = await serialized(() => evalIn(t.sessionId, `(() => { const t = TEMPLATES.find(x => x.id === ${JSON.stringify(a.template)}); if (!t) return null; return { name: t.name, w: t.w, h: t.h, palette: t.pal.slice(), pages: t.pages().map(p => ({ bg: p.bg, title: p.title, elements: p.elements })) }; })()`));
        if (!tpl) throw new Error(`Unknown template "${a.template}". See get_schema for the ids.`);
        doc = tpl; if (a.pages) doc.pages = a.pages;
      } else doc = { pages: a.pages };
      if (a.preset) {
        const t = await getRenderer();
        const pr = await serialized(() => evalIn(t.sessionId, `PRESETS.find(p => p.id === ${JSON.stringify(a.preset)}) || null`));
        if (!pr || !pr.w) throw new Error(`Unknown or non-sized preset "${a.preset}". See get_schema for the ids.`);
        doc.w = pr.w; doc.h = pr.h;
      }
      if (a.width) doc.w = a.width; if (a.height) doc.h = a.height;
      doc.name = a.name || doc.name || 'Untitled'; if (a.palette) doc.palette = a.palette;
      doc = applyBrand(doc, a.brand === 'none' ? null : (await readBrands())[a.brand || 'default'] || null);
      doc = normalizeDoc(doc); await mathToImages(doc); const imgNotes = await embedRemoteImages(doc);
      const id = newId(doc.name), url = await previewOf(doc);
      await writeDesign(id, doc);
      return [text(`Created "${doc.name}" (${doc.w}x${doc.h}, ${doc.pages.length} page(s)).\nid: ${id}\neditor: ${editorUrl(id)}\nText heights measured on render (use them to check overlaps): ${JSON.stringify(Object.fromEntries(allElements(doc).filter(x => x.el.type === 'text').map(x => [x.el.id, Math.round(x.el.h)])))}${notesOf(doc)}${imgNotes.length ? '\n- ' + imgNotes.join('\n- ') : ''}`), image(url)];
    },
  },
  {
    name: 'read_design',
    description: 'Read a design: its pages, element ids, positions, texts and styles. By default embedded images are shortened; pass full=true for the exact JSON. Returns a preview of the requested page. Use this to see what the person changed by hand in the editor before you edit.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, page: { type: 'number', description: 'Page to preview (default 0).' }, full: { type: 'boolean' }, preview: { type: 'boolean', description: 'Default true.' } }, required: ['id'] },
    async run(a) {
      const { doc } = await readDesign(a.id);
      const out = [];
      let url = null; if (a.preview !== false) url = await previewOf(doc, a.page || 0);
      out.push(text(`"${doc.name}" ${doc.w}x${doc.h}, ${doc.pages.length} page(s). editor: ${editorUrl(a.id)}`));
      out.push(json(a.full ? stripImages(doc) : { outline: summarize(doc) }));
      if (url) out.push(image(url)); return out;
    },
  },
  {
    name: 'edit_design',
    description: 'Apply one or more operations to a design and return a preview. The editor picks up the change within a couple of seconds if the person has it open. Operations (field "op"): rename {name}; replace_text {find, replace, page?, id?}; update_element {id, set:{...props}} (nested objects like fx are merged); add_element {page?, element, index?}; delete_element {id}; reorder {id, to: front|back|forward|backward}; add_page {bg?, title?, elements?, index?}; delete_page {page}; set_page {page, bg?, title?, pattern?} (pattern: a procedural background drawn under everything as a locked image: {kind: dots|grid|lines|waves|topo|blobs|mesh|noise, colors:[background, ink, ink2...] (default: page bg + palette), seed, density 0.3-3, opacity 0-1}; the same seed gives the same background; pattern:null removes it); resize_canvas {width, height, scale_content?}. Operations are applied in order and either all succeed or none are saved.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, operations: { type: 'array', items: { type: 'object', properties: { op: { type: 'string' } }, required: ['op'] } }, preview_page: { type: 'number' } }, required: ['id', 'operations'] },
    async run(a) {
      const { doc } = await readDesign(a.id);
      const notes = applyOps(doc, a.operations);
      const next = normalizeDoc(doc); await mathToImages(next); notes.push(...await embedRemoteImages(next)); const url = await previewOf(next, a.preview_page || 0);
      await writeDesign(a.id, next);
      return [text(`${notes.join('\n')}\nSaved. editor: ${editorUrl(a.id)}${notesOf(next)}`), image(url)];
    },
  },
  {
    name: 'export_design',
    description: 'Export a design to files: png, jpeg, svg, pdf or pptx. svg: one vector file per page (shapes, charts, tables and icons stay vectors, text stays editable text; photos are embedded; fonts are linked from Fontsource/Google Fonts, so they need internet to show when the file is opened). pdf: one page per design page, sized exactly to the canvas; by default vector with selectable, searchable text (vector:false gives a PDF of page images with the real text laid invisibly on top, still searchable). pptx: PowerPoint, one slide per page; every text is an editable text box over a picture of the rest of the page, so charts, tables and icons are not editable there. Returns the file paths. Default folder: <CANVI_DIR>/exports/<id>/.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, format: { type: 'string', enum: ['png', 'jpeg', 'svg', 'pdf', 'pptx'] }, scale: { type: 'number', description: 'Pixel multiplier for png/jpeg and image PDFs (default 1 for images, 2 for pdf).' }, vector: { type: 'boolean', description: 'pdf only. Default true: vector PDF with selectable text. false: each page as an image.' }, page: { type: 'number', description: 'Export only this page (default: all).' }, output_dir: { type: 'string' } }, required: ['id', 'format'] },
    async run(a) {
      const { doc } = await readDesign(a.id); const fmt = a.format;
      if (!['png', 'jpeg', 'svg', 'pdf', 'pptx'].includes(fmt)) throw new Error('format must be png, jpeg, svg, pdf or pptx.');
      if (fmt === 'pptx') {
        const idx = a.page == null ? doc.pages.map((_, i) => i) : [a.page]; if (idx.some(i => !doc.pages[i])) throw new Error(`The design has no page ${a.page}.`);
        const bare = JSON.parse(JSON.stringify(doc)); bare.pages.forEach(pg => pg.elements.forEach(el => { if (el.type === 'text') el.hidden = true; if (el.type === 'shape') el.text = ''; }));
        const r = await render(bare, { scale: Math.min(+a.scale || 2, 4000 / Math.max(doc.w, doc.h)), pages: a.page == null ? 'all' : a.page, fmt: 'png' });
        const dir = a.output_dir ? path.resolve(a.output_dir) : path.join(EXPORTS, a.id); await fsp.mkdir(dir, { recursive: true });
        const f = path.join(dir, `${a.id}.pptx`);
        await fsp.writeFile(f, buildPptx(r.urls.map((u, i) => ({ png: Buffer.from(dataB64(u), 'base64'), boxes: textBoxes(doc, idx[i]) })), doc.w, doc.h));
        return [text(`Exported 1 file(s):
${f}
Texts are editable PowerPoint text boxes; the fonts must be installed on the computer that opens it (otherwise PowerPoint substitutes them).`)];
      }
      const scale = Math.min(Math.max(+a.scale || (fmt === 'pdf' ? 2 : 1), 0.25), 8), pages = a.page == null ? 'all' : a.page;
      const dir = a.output_dir ? path.resolve(a.output_dir) : path.join(EXPORTS, a.id); await fsp.mkdir(dir, { recursive: true });
      const files = [], suffix = (r, i) => (r.urls.length > 1 || a.page != null ? '-p' + (r.pageIndexes[i] + 1) : '');
      let note = '';
      if (fmt === 'svg') {
        const r = await render(doc, { pages, fmt: 'svg' });
        for (let i = 0; i < r.urls.length; i++) { const f = path.join(dir, `${a.id}${suffix(r, i)}.svg`); await fsp.writeFile(f, r.urls[i]); files.push(f); }
      } else if (fmt === 'pdf' && a.vector !== false) {
        const r = await render(doc, { pages, fmt: 'svg', fonts: false });
        const f = path.join(dir, `${a.id}${a.page != null ? '-p' + (a.page + 1) : ''}.pdf`); await fsp.writeFile(f, await toVectorPdf(r.urls, doc.w, doc.h, r.fontLinks, r.fontSpecs)); files.push(f);
        note = '\nVector PDF: text is selectable and searchable; photos are embedded as images.';
      } else {
        const r = await render(doc, { scale, pages, fmt: fmt === 'jpeg' ? 'jpeg' : 'png' });
        if (fmt === 'pdf') { const f = path.join(dir, `${a.id}.pdf`); await fsp.writeFile(f, await toPdf(r.urls, doc.w, doc.h, r.pageIndexes.map(i => textBoxes(doc, i)))); files.push(f); }
        else for (let i = 0; i < r.urls.length; i++) { const f = path.join(dir, `${a.id}${suffix(r, i)}.${fmt === 'jpeg' ? 'jpg' : 'png'}`); await fsp.writeFile(f, Buffer.from(dataB64(r.urls[i]), 'base64')); files.push(f); }
      }
      const out = [text(`Exported ${files.length} file(s):\n${files.join('\n')}${note}`)];
      if (fmt === 'png' || fmt === 'jpeg') { const pr = await previewOf(doc, 0); out.push(image(pr)); }
      return out;
    },
  },
  {
    name: 'add_visual',
    description: 'Napkin-style: turn a list of ideas into a laid-out, editable diagram on a page. kinds: process (steps in sequence), list (numbered detail), cards, compare (exactly 2 items, text split with ";" becomes bullets), timeline (titles are dates), cycle, hierarchy (title = root; items may carry children:[...]), pyramid, funnel, matrix (exactly 4 items, optional xLabel/yLabel), stats (items {value, title, text}), venn (2-3 items, optional center). Items are strings "Title: detail" or objects {title, text, value, children}. Omit kind to let Canvi pick the best one for the items. Position it with x, y, w, h (pixels; defaults fill the lower 60% of the page). theme: a name from get_schema visualThemes, "auto" (default, copies the palette and fonts of the page) or an object {bg, ink, sub, accent, accent2, line, card, head, body}. Elements are named <name>-1, <name>-2 ... and grouped, so later edit_design calls can restyle them. Returns a preview.',
    inputSchema: { type: 'object', properties: {
      id: { type: 'string', description: 'Design id.' }, page: { type: 'number', description: 'Page index (default 0).' },
      kind: { type: 'string', enum: ['process', 'list', 'cards', 'compare', 'timeline', 'cycle', 'hierarchy', 'pyramid', 'funnel', 'matrix', 'stats', 'venn'] },
      items: { type: 'array', items: {}, description: 'Ideas: strings "Title: detail" or objects.' },
      x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' }, size: { type: 'number', description: 'Base text size in px (default scales with the box).' },
      theme: {}, title: { type: 'string', description: 'Root text for hierarchy.' }, xLabel: { type: 'string' }, yLabel: { type: 'string' }, center: { type: 'string' }, numbered: { type: 'boolean', description: 'list only: false hides the numbers.' },
      name: { type: 'string', description: 'Prefix for the element ids (default: the kind).' } }, required: ['id', 'items'] },
    async run(a) {
      const { doc } = await readDesign(a.id);
      const pi = a.page || 0; if (!doc.pages[pi]) throw new Error(`The design has no page ${pi}.`);
      const spec = { ...a }; delete spec.id; delete spec.page; delete spec.name;
      const slim = { name: doc.name, w: doc.w, h: doc.h, palette: doc.palette || [], pages: doc.pages.map((pg, i) => ({ bg: pg.bg, elements: i === pi ? pg.elements.filter(e => e.type !== 'image') : [] })) };
      const t = await getRenderer();
      const built = await serialized(() => evalIn(t.sessionId, `(async () => { const d = ${JSON.stringify(slim)}; migrate(d); doc = d; pageIdx = ${pi}; sel = []; const spec = ${JSON.stringify(spec)}; const T = vTheme(spec.theme); await Promise.all([T.head, T.body].flatMap(f => [400, 600, 700].map(w => fontReady(f, w)))); await document.fonts.ready; const r = buildVisual(spec); return { kind: r.kind, elements: r.elements, box: r.box }; })()`));
      let prefix = String(a.name || built.kind).replace(/[^a-z0-9-]/gi, '') || 'visual';
      const used = allElements(doc).map(x => x.el.id); if (used.some(id => id.startsWith(prefix + '-'))) { let n = 2; while (used.some(id => id.startsWith(prefix + '-' + n + '-'))) n++; prefix = prefix + '-' + n; }
      built.elements.forEach((e, i) => { e.id = `${prefix}-${i + 1}`; });
      const notes = applyOps(doc, built.elements.map(element => ({ op: 'add_element', page: pi, element })));
      const next = normalizeDoc(doc), url = await previewOf(next, pi);
      await writeDesign(a.id, next);
      return [text(`Added "${built.kind}" (${built.elements.length} elements named ${prefix}-1 ... ${prefix}-${built.elements.length}, grouped) on page ${pi}, box x=${Math.round(built.box.x)} y=${Math.round(built.box.y)} w=${Math.round(built.box.w)} h=${Math.round(built.box.h)}.\nSaved. editor: ${editorUrl(a.id)}${notesOf(next)}`), image(url)];
    },
  },
  {
    name: 'audit_design',
    description: 'Review a design before delivering it. Reports, by page: text too small for the canvas, too many words, text overlaps or leaving the canvas, low contrast, leftover placeholder text and empty photo frames, titles that are labels instead of conclusions, charts or tables without a source line, and the traces that make a deck look machine-made (the same layout on consecutive pages, equal cards in a row, gradients, decorative accent bars, more than 3 colour families, em dashes, emojis, "not X but Y" phrasing, stock phrases). Returns a score and the findings; fix errors and warnings with edit_design or add_visual and run it again. formal=false skips the style rules.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, formal: { type: 'boolean', description: 'Default true: also apply the sober, human-looking style rules.' } }, required: ['id'] },
    async run(a) {
      const { doc } = await readDesign(a.id);
      return [text(await auditText(doc, a.formal !== false))];
    },
  },
  {
    name: 'search_assets',
    description: 'Search free online assets without any API key. kind "photos": openly licensed photos (CC BY, CC BY-SA, CC0, public domain) from Openverse and Wikimedia Commons; each result has src and a credit line: use {type:"image", src, credit} and put the credit visibly in the design (small text by the photo or on a credits page), audit_design warns when it is missing. kind "icons": Iconify (more than 200,000 icons from 150+ open sets; Spanish words like "célula" or "corazón" are translated). Returns names like "lucide:microscope" to use as {type:"graphic", icon:"lucide:microscope", w, fill} in create_design or edit_design; keep one set (one prefix) per design so the icons match. kind "fonts": Google Fonts and Fontsource (about 2,100 families) filtered by name and category; use the family name as the text "font". With preview=true (icons only) you also get an image of the results.',
    inputSchema: { type: 'object', properties: {
      kind: { type: 'string', enum: ['icons', 'fonts', 'photos'] }, query: { type: 'string', description: 'Words to search (icons) or part of the family name (fonts; may be empty when category is given).' },
      prefixes: { type: 'string', description: 'icons: comma-separated sets, e.g. "lucide,tabler,ph,mdi,material-symbols,healthicons,carbon,fluent".' },
      category: { type: 'string', enum: ['Sans', 'Serif', 'Display', 'Manuscrita', 'Mono'], description: 'fonts only.' }, source: { type: 'string', enum: ['all', 'openverse', 'wikimedia'], description: 'photos only (default all).' },
      limit: { type: 'number', description: 'Default 24, max 64.' }, preview: { type: 'boolean', description: 'icons and photos: also return a contact sheet image (default true).' } }, required: ['kind'] },
    async run(a) {
      const t = await getRenderer(), limit = Math.min(Math.max(+a.limit || 24, 1), 64);
      if (a.kind === 'fonts') {
        const r = await serialized(() => evalIn(t.sessionId, `searchFonts(${JSON.stringify(a.query || '')}, ${JSON.stringify(a.category || null)}, ${limit})`));
        return [text(`${r.length} font(s)${a.query ? ` matching "${a.query}"` : ''}${a.category ? ` (${a.category})` : ''}. Use the family as "font"; weights lists what exists.`), json(r)];
      }
      if (a.kind === 'photos') {
        if (!a.query) throw new Error('query is required for photos.');
        const list = await serialized(() => evalIn(t.sessionId, `searchPhotos(${JSON.stringify(a.query)}, { limit: ${Math.min(limit, 40)}, source: ${JSON.stringify(a.source || 'all')} })`));
        const out = [text(list.length ? `${list.length} photo(s) for "${a.query}". Numbers match the contact sheet. Use {type:"image", src, credit} and show the credit in the design.` : `No openly licensed photos for "${a.query}". Try English or other words.`), json(list.map((p, i) => ({ n: i + 1, src: p.src, w: p.w, h: p.h, credit: p.credit, page: p.page })))];
        if (list.length && a.preview !== false) {
          const cols = 6, cw = 200, ch = 170, rows = Math.ceil(list.length / cols);
          const sheet = { name: 'photos', w: cols * cw, h: rows * ch, pages: [{ bg: '#ffffff', elements: list.flatMap((p, i) => [
            { type: 'image', src: p.thumb, x: (i % cols) * cw + 6, y: Math.floor(i / cols) * ch + 6, w: cw - 12, h: ch - 34, fit: 'cover' },
            { type: 'text', text: String(i + 1), x: (i % cols) * cw + 6, y: Math.floor(i / cols) * ch + ch - 26, w: cw - 12, size: 14, font: 'Inter', weight: 700, align: 'center', color: '#333333' }]) }] };
          const sd = normalizeDoc(sheet); await embedRemoteImages(sd); const r = await render(sd, { scale: 1, pages: 0, fmt: 'jpeg' }); out.push(image(r.urls[0]));
        }
        return out;
      }
      if (a.kind !== 'icons') throw new Error('kind must be "icons", "fonts" or "photos".');
      if (!a.query) throw new Error('query is required for icons.');
      const names = await serialized(() => evalIn(t.sessionId, `searchIcons(${JSON.stringify(a.query)}, { limit: ${limit}, prefixes: ${JSON.stringify(a.prefixes || '')} || undefined })`));
      const out = [text(names.length ? `${names.length} icon(s) for "${a.query}":\n${names.join(', ')}` : `No icons for "${a.query}". Try an English word or fewer words.`)];
      if (names.length && a.preview !== false) {
        const cols = 8, cell = 120, rows = Math.ceil(names.length / cols);
        const sheet = { name: 'icons', w: cols * cell, h: rows * cell, pages: [{ bg: '#ffffff', elements: names.flatMap((n, i) => [
          { type: 'graphic', icon: n, x: (i % cols) * cell + 34, y: Math.floor(i / cols) * cell + 14, w: 52, fill: '#1b1d2a' },
          { type: 'text', text: n.length > 22 ? n.slice(0, 21) + '…' : n, x: (i % cols) * cell + 4, y: Math.floor(i / cols) * cell + 78, w: cell - 8, size: 11, font: 'Inter', align: 'center', color: '#555555' }]) }] };
        const r = await render(normalizeDoc(sheet), { scale: 1, pages: 0, fmt: 'png' }); out.push(image(r.urls[0]));
      }
      return out;
    },
  },
  {
    name: 'resize_design',
    description: 'Magic resize: make a copy of a design in another format (a preset such as ig, story, slide, a4v, a4h, poster, or width/height). mode "smart" (default): when a landscape page becomes portrait (slide to story, post or A4), the page is laid out again top to bottom in one column at a readable size (side-by-side columns stacked, header on top, footer at the bottom); otherwise every block (an add_visual diagram, or an element with what sits inside it) keeps its relative place and is scaled uniformly, so nothing is distorted. Full-bleed backgrounds stretch to the new edges. mode "fit" scales the whole page and centres it. Returns the new id, a preview and the design review of the copy, which lists what still needs a hand (text too small, overflow). The original is not changed.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, preset: { type: 'string' }, width: { type: 'number' }, height: { type: 'number' }, mode: { type: 'string', enum: ['smart', 'fit'] }, name: { type: 'string' }, preview_page: { type: 'number' } }, required: ['id'] },
    async run(a) {
      const { doc } = await readDesign(a.id);
      let W = Math.round(+a.width || 0), H = Math.round(+a.height || 0);
      if (a.preset) { const t = await getRenderer(); const pr = await serialized(() => evalIn(t.sessionId, `PRESETS.find(p => p.id === ${JSON.stringify(a.preset)}) || null`)); if (!pr || !pr.w) throw new Error(`Unknown or non-sized preset "${a.preset}". See get_schema for the ids.`); W = pr.w; H = pr.h; }
      if (!(W > 0 && H > 0)) throw new Error('Give a preset or a positive width and height.');
      const laid = relayout(JSON.parse(JSON.stringify(doc)), W, H, a.mode === 'fit' ? 'fit' : 'smart');
      // diagrams made with add_visual are drawn again for their new box instead of shrinking (only if their texts were not edited)
      for (let pi = 0; pi < laid.pages.length; pi++) {
        const pg = laid.pages[pi], jobs = pg._rebuild || []; delete pg._rebuild;
        for (const j of jobs) {
          const old = pg.elements.filter(e => e.gid === j.gid), spec = old[0] && old[0].vspec; if (!spec) continue;
          const t = await getRenderer(), slim = { name: laid.name, w: W, h: H, palette: laid.palette || [], pages: [{ bg: pg.bg, elements: pg.elements.filter(e => e.type === 'text' && e.gid !== j.gid).slice(0, 3) }] };
          try {
            const built = await serialized(() => evalIn(t.sessionId, `(async () => { const d = ${JSON.stringify(slim)}; migrate(d); doc = d; pageIdx = 0; sel = []; const spec = ${JSON.stringify({ ...spec, x: j.x, y: j.y, w: j.w, h: j.h })}; const T = vTheme(spec.theme); await Promise.all([T.head, T.body].flatMap(f => [400, 600, 700].map(w => fontReady(f, w)))); await document.fonts.ready; return buildVisual(spec).elements; })()`));
            const prefix = String(old[0].id).replace(/-\d+$/, ''), at = pg.elements.indexOf(old[0]);
            built.forEach((e, i) => { e.id = `${prefix}-${i + 1}`; e.gid = j.gid; });
            pg.elements = pg.elements.filter(e => e.gid !== j.gid); pg.elements.splice(at, 0, ...built);
          } catch { /* keep the scaled copy */ }
        }
      }
      const next = normalizeDoc(laid);
      next.name = a.name || `${doc.name} (${a.preset || `${W}x${H}`})`;
      const id = newId(next.name), url = await previewOf(next, a.preview_page || 0); await writeDesign(id, next);
      return [text(`Resized copy "${next.name}" (${W}x${H}, ${next.pages.length} page(s)).\nid: ${id}\neditor: ${editorUrl(id)}${notesOf(next)}\nReview of the copy:\n${await auditText(next, true, 25)}`), image(url)];
    },
  },
  {
    name: 'suggest_visuals',
    description: 'Napkin-style choice: draw the same ideas as several kinds of diagram (up to 4 that fit the number and type of ideas, or the kinds you pass) on one contact sheet, without changing the design. Look at the sheet, pick the clearest, then call add_visual with that kind. Items are "Title: detail" strings, as in add_visual.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Design id (its size, palette and page background are used).' }, page: { type: 'number' }, items: { type: 'array', items: {} }, kinds: { type: 'array', items: { type: 'string' } }, theme: {}, w: { type: 'number', description: 'Box width the diagram will get (default: page width minus margins).' }, h: { type: 'number' } }, required: ['id', 'items'] },
    async run(a) {
      const { doc } = await readDesign(a.id);
      const pi = a.page || 0; if (!doc.pages[pi]) throw new Error(`The design has no page ${pi}.`);
      const t = await getRenderer();
      const slim = { name: doc.name, w: doc.w, h: doc.h, palette: doc.palette || [], pages: [{ bg: doc.pages[pi].bg, elements: doc.pages[pi].elements.filter(e => e.type === 'text').slice(0, 3) }] };
      const bw = Math.round(a.w || doc.w * .86), bh = Math.round(a.h || Math.min(doc.h * .6, bw * .62));
      const built = await serialized(() => evalIn(t.sessionId, `(async () => { const d = ${JSON.stringify(slim)}; migrate(d); doc = d; pageIdx = 0; sel = [];
        const items = ${JSON.stringify(a.items)}, want = ${JSON.stringify(a.kinds || null)}, kinds = (want || vSuggest(items)).filter(k => VISUAL_KINDS[k]).slice(0, 4);
        const T = vTheme(${JSON.stringify(a.theme ?? null)}); await Promise.all([T.head, T.body].flatMap(f => [400, 600, 700].map(w => fontReady(f, w)))); await document.fonts.ready;
        const out = []; for (const kind of kinds) { try { const r = buildVisual({ kind, items, theme: ${JSON.stringify(a.theme ?? null)}, x: 0, y: 0, w: ${bw}, h: ${bh} }); out.push({ kind, name: VISUAL_KINDS[kind].name, elements: r.elements }); } catch (e) { out.push({ kind, error: e.message }); } }
        return out; })()`));
      const ok = built.filter(b => b.elements), cols = ok.length > 1 ? 2 : 1, rows = Math.ceil(ok.length / cols), pad = Math.round(bw * .06), label = Math.round(Math.max(18, bw / 40));
      if (!ok.length) throw new Error(`No diagram fits these items: ${built.map(b => `${b.kind}: ${b.error}`).join('; ') || 'try other kinds'}.`);
      const cellW = bw + pad * 2, cellH = bh + pad * 2 + label * 2;
      const sheet = { name: 'visuals', w: cellW * cols, h: cellH * rows, pages: [{ bg: doc.pages[pi].bg && typeof doc.pages[pi].bg === 'string' ? doc.pages[pi].bg : '#ffffff', elements: ok.flatMap((b, i) => {
        const cx = (i % cols) * cellW, cy = Math.floor(i / cols) * cellH;
        return [{ type: 'text', text: `${i + 1}. ${b.kind} (${b.name})`, x: cx + pad, y: cy + pad * .6, w: bw, size: label, weight: 700, font: 'Inter', color: '#5b4de8' },
          ...b.elements.map(e => ({ ...e, x: e.x + cx + pad, y: e.y + cy + pad + label * 2 }))];
      }) }] };
      const r = await render(normalizeDoc(sheet), { scale: Math.min(1, 1600 / Math.max(sheet.w, sheet.h)), pages: 0, fmt: 'png' });
      const failed = built.filter(b => b.error).map(b => `${b.kind}: ${b.error}`);
      return [text(`${ok.length} option(s) for the same ideas: ${ok.map((b, i) => `${i + 1}. ${b.kind}`).join(', ')}.${failed.length ? `\nNot possible: ${failed.join('; ')}` : ''}\nPick one and call add_visual with that kind (box w=${bw}, h=${bh} fits what you see).`), image(r.urls[0])];
    },
  },
  {
    name: 'brand_kit',
    description: 'Read or save brand kits (for a course, a group or a lab): palette, heading and body fonts and a logo. With only name (or nothing) it lists the kits; with palette/fonts/logo it saves that kit. create_design applies the kit named "default" (or the one passed as brand) to everything the design leaves unset. logo: path or URL of an image, stored embedded; place it with {type:"image", src:"brand:<name>"}.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Kit name (default "default").' }, palette: { type: 'array', items: { type: 'string' }, description: 'Hex colours: background, main ink, accents...' }, headFont: { type: 'string' }, bodyFont: { type: 'string' }, logo: { type: 'string' }, remove: { type: 'boolean' } } },
    async run(a) {
      const kits = await readBrands(), name = String(a.name || 'default');
      if (a.remove) { delete kits[name]; await fsp.writeFile(BRANDS, JSON.stringify(kits, null, 1)); return [text(`Kit "${name}" removed.`)]; }
      if (a.palette || a.headFont || a.bodyFont || a.logo) {
        if (a.palette && (!Array.isArray(a.palette) || !a.palette.every(isHex))) throw new Error('palette must be a list of hex colours like "#0b6e4f".');
        const kit = { ...(kits[name] || {}), ...(a.palette ? { palette: a.palette } : {}), ...(a.headFont ? { headFont: a.headFont } : {}), ...(a.bodyFont ? { bodyFont: a.bodyFont } : {}) };
        if (a.logo) { const tmp = normalizeDoc({ pages: [{ elements: [{ type: 'image', src: a.logo }] }] }); await embedRemoteImages(tmp); kit.logo = tmp.pages[0].elements[0].src; if (!kit.logo.startsWith('data:')) throw new Error('Could not download the logo.'); }
        kits[name] = kit; await fsp.mkdir(ROOT, { recursive: true }); await fsp.writeFile(BRANDS, JSON.stringify(kits, null, 1));
        return [text(`Kit "${name}" saved in ${BRANDS}.`), json({ ...kit, logo: kit.logo ? `<embedded, ${Math.round(kit.logo.length / 1024)} KB>` : undefined })];
      }
      const list = Object.fromEntries(Object.entries(kits).map(([k, v]) => [k, { ...v, logo: v.logo ? `brand:${k}` : undefined }]));
      return [text(Object.keys(kits).length ? `${Object.keys(kits).length} kit(s). "default" is applied to new designs.` : 'No brand kits yet. Save one with name, palette, headFont, bodyFont and logo.'), json(list)];
    },
  },
  {
    name: 'list_designs',
    description: 'List the saved designs (newest first) with id, name, size, number of pages and last modification.',
    inputSchema: { type: 'object', properties: {} },
    async run() { const l = await listDesigns(); return [text(`${l.length} design(s) in ${DESIGNS}\nAll designs: http://127.0.0.1:${PORT}/`), json(l)]; },
  },
  {
    name: 'open_editor',
    description: 'Open a design in the Canvi editor in the person\'s browser, so they can move, restyle and add things by hand. Their changes are saved automatically and you can read them with read_design.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, open: { type: 'boolean', description: 'Open the browser window (default true). False only returns the link.' } }, required: ['id'] },
    async run(a) { await readDesign(a.id); const u = editorUrl(a.id); const ok = a.open === false ? false : openInBrowser(u); return [text(`${ok ? 'Opened in the browser: ' : 'Link: '}${u}\nThe link only works while this Canvi server is running (it starts with Claude).`)]; },
  },
  {
    name: 'duplicate_design',
    description: 'Copy a design under a new name and return the new id.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } }, required: ['id'] },
    async run(a) { const { doc } = await readDesign(a.id); doc.name = a.name || `${doc.name} (copy)`; const id = newId(doc.name); await writeDesign(id, doc); return [text(`Copied to id: ${id}\neditor: ${editorUrl(id)}`)]; },
  },
  {
    name: 'delete_design',
    description: 'Move a design to the trash folder (<CANVI_DIR>/trash). It is not erased permanently. Only call it when the person asked.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    async run(a) { await readDesign(a.id); const dest = path.join(TRASH, path.basename(fileOf(a.id))); await fsp.rename(fileOf(a.id), dest); return [text(`Moved to ${dest}`)]; },
  },
];

/* ------------------------------------------------------------------- mcp */
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
async function handle(msg) {
  const { id, method, params } = msg;
  const reply = result => id !== undefined && send({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => id !== undefined && send({ jsonrpc: '2.0', id, error: { code, message } });
  try {
    if (method === 'initialize') return reply({ protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'canvi', version: VERSION },
      instructions: 'Canvi is a design editor (posters, infographics, social posts, slides, A4 documents). Call get_schema once, build with create_design, look at the preview image, refine with edit_design, deliver with export_design, and offer open_editor so the person can touch it up by hand.' });
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    if (method === 'tools/call') {
      const tool = TOOLS.find(t => t.name === params?.name);
      if (!tool) return fail(-32602, `Unknown tool ${params?.name}`);
      try { return reply({ content: await tool.run(params.arguments || {}) }); }
      catch (e) { log('tool error', params.name, e.message); return reply({ isError: true, content: [text(String(e.message || e))] }); }
    }
    if (method?.startsWith('notifications/')) return;
    fail(-32601, `Method not found: ${method}`);
  } catch (e) { fail(-32603, String(e.message || e)); }
}

function shutdown() { stopBrowser(); try { server.close(); } catch { /* closed */ } setTimeout(() => process.exit(0), 200); }
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
process.on('exit', () => { try { browser?.child.kill(); } catch { /* gone */ } });

if (process.argv.includes('--version')) { console.log(VERSION); process.exit(0); }

/* ---------------------------------------------------- standalone app mode */
// `node server.mjs --app`: no MCP; serves the editor and shows it in a Chrome/Edge app window, and quits when that window closes.
const APP_PORT_FILE = path.join(ROOT, 'app.port');
const APP_PROFILE = path.join(ROOT, 'app-profile');
function appWindow(url) {
  const exe = findBrowser();
  if (!exe) throw new Error('Could not find Chrome, Edge or Chromium. Install one of them or set CHROME_PATH to its executable.');
  return spawn(exe, [`--app=${url}`, `--user-data-dir=${APP_PROFILE}`, '--no-first-run', '--no-default-browser-check', '--window-size=1440,900'], { stdio: 'ignore' });
}
if (process.argv.includes('--app')) {
  // Already running? Open one more window on it (same profile, so the browser hands it over) and leave.
  const old = +(await fsp.readFile(APP_PORT_FILE, 'utf8').catch(() => '')) || 0;
  if (old && await fetch(`http://127.0.0.1:${old}/api/designs`, { signal: AbortSignal.timeout(800) }).then(r => r.ok, () => false)) {
    appWindow(`http://127.0.0.1:${old}/`).unref(); process.exit(0);
  }
  await listen();
  await fsp.writeFile(APP_PORT_FILE, String(PORT));
  log(`app on http://127.0.0.1:${PORT}  designs in ${DESIGNS}`);
  appWindow(`http://127.0.0.1:${PORT}/`).on('exit', () => { fs.rmSync(APP_PORT_FILE, { force: true }); shutdown(); });
} else {
await listen();
log(`editor on http://127.0.0.1:${PORT}  designs in ${DESIGNS}`);
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    handle(msg);
  }
});
process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);
// If the client dies without closing the pipe, do not stay behind holding the port and a browser.
const parent = process.ppid;
setInterval(() => { try { process.kill(parent, 0); } catch { shutdown(); } }, 5000).unref();
}
