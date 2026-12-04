// Test for vector export (SVG and PDF with selectable text), resize_design, suggest_visuals and the colour-blind check.
// Needs Chrome/Edge/Chromium. Icons and fonts that are not cached need internet; the test does not depend on them.
// Run: node test/export.test.mjs   (uses a temporary CANVI_DIR; set CHROME_PATH if the browser is not found)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvi-test-'));
const srv = spawn(process.execPath, [path.join(here, '..', 'server.mjs')], { env: { ...process.env, CANVI_DIR: dir, CANVI_PORT: '8898' }, stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '', next = 1; const waiting = new Map();
srv.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m); } });
const rpc = (method, params) => new Promise(res => { const id = next++; waiting.set(id, res); srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
const call = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); if (r.error || r.result.isError) throw new Error(JSON.stringify(r.error || r.result.content)); return r.result.content; };
const has = cmd => { try { execFileSync('which', [cmd]); return true; } catch { return false; } };

const RED_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAwMDAxMDAAAAeBgEE8PeJ3QAAAABJRU5ErkJggg==';
const ICON = '<path fill="currentColor" d="M12 2 2 22h20z"/>';

try {
  await rpc('initialize', {});
  const tools = (await rpc('tools/list', {})).result.tools.map(t => t.name);
  for (const t of ['resize_design', 'suggest_visuals']) assert.ok(tools.includes(t), `tool ${t} listed`);

  const cr = await call('create_design', { name: 'vector', width: 1200, height: 800, pages: [{ bg: { type: 'linear', angle: 135, stops: ['#ffffff', '#e8eefc'] }, elements: [
    { id: 'title', type: 'text', text: 'Vector export keeps text', font: 'Inter', weight: 700, size: 56, x: 60, y: 50, w: 1080, color: '#1b1d2a' },
    { id: 'box', type: 'shape', shape: 'rrect', x: 60, y: 180, w: 340, h: 200, fill: '#2f5bd3', radius: 24, text: 'Inside a shape', color: '#ffffff' },
    { id: 'star', type: 'shape', shape: 'star', x: 440, y: 180, w: 200, h: 200, fill: '#e0a030', rot: 15 },
    { id: 'arrow', type: 'line', x: 680, y: 260, w: 200, h: 24, stroke: '#1b1d2a', strokeW: 4, capEnd: 'arrow', dash: 'dashed' },
    { id: 'ico', type: 'graphic', svg: ICON, svgW: 24, svgH: 24, x: 920, y: 190, w: 120, h: 120, fill: '#0b6e4f' },
    { id: 'photo', type: 'image', src: RED_PNG, x: 60, y: 420, w: 220, h: 160, frame: 'ellipse' },
    { id: 'tbl', type: 'table', x: 320, y: 420, w: 380, cells: [['Group', 'Mean'], ['Control', '2.1'], ['Treated', '3.4']], style: 'booktabs' },
    { id: 'ch', type: 'chart', kind: 'bar', x: 740, y: 400, w: 400, h: 260, data: [{ label: 'A', value: 4 }, { label: 'B', value: 7 }, { label: 'C', value: 5 }], highlight: 'B' },
    { id: 'src', type: 'text', text: 'Source: test data', size: 18, x: 60, y: 720, w: 600, color: '#555555' }] }] });
  const id = cr[0].text.match(/id: (\S+)/)[1];

  const png = (await call('export_design', { id, format: 'png' }))[0].text.split('\n')[1];
  const svgFile = (await call('export_design', { id, format: 'svg' }))[0].text.split('\n')[1];
  const svg = fs.readFileSync(svgFile, 'utf8');
  assert.match(svg, /^<svg [^>]*viewBox="0 0 1200 800"/);
  assert.match(svg, /<text[^>]*>Vector export keeps text<\/text>/, 'title is real text');
  assert.match(svg, />Inside a shape</, 'shape text is real text');
  assert.match(svg, />Treated</, 'table text is real text');
  assert.match(svg, /<linearGradient/, 'gradient background stays a gradient');
  assert.match(svg, /<svg [^>]*viewBox="0 0 24 24"/, 'icon stays an inline vector');
  assert.match(svg, /stroke-dasharray/, 'dashed line');
  assert.equal((svg.match(/<image /g) || []).length, 1, 'only the photo is embedded as an image');

  const pdf = (await call('export_design', { id, format: 'pdf' }))[0].text.split('\n')[1];
  assert.ok(fs.statSync(pdf).size > 2000);
  if (has('pdftotext')) {
    const txt = execFileSync('pdftotext', [pdf, '-'], { encoding: 'utf8' });
    for (const s of ['Vector export keeps text', 'Inside a shape', 'Treated', 'Source: test data']) assert.ok(txt.includes(s), `PDF text contains "${s}"`);
  }
  const rasterPdf = (await call('export_design', { id, format: 'pdf', vector: false, output_dir: path.join(dir, 'raster') }))[0].text.split('\n')[1];
  if (has('pdftotext')) assert.match(execFileSync('pdftotext', [rasterPdf, '-'], { encoding: 'utf8' }), /Vector export keeps text/, 'image PDF keeps an invisible text layer');

  // Magic resize: a copy in another format, uniform scale, full-bleed backgrounds stretched.
  const rs = await call('resize_design', { id, preset: 'story' });
  const id2 = rs[0].text.match(/id: (\S+)/)[1];
  const d2 = JSON.parse(fs.readFileSync(path.join(dir, 'designs', id2 + '.canvi.json'), 'utf8'));
  assert.equal(d2.w, 1080); assert.equal(d2.h, 1920);
  const t2 = d2.pages[0].elements.find(e => e.id === 'title');
  assert.ok(t2.x >= 0 && t2.x + t2.w <= 1080 + 1, 'title inside the new canvas');
  assert.match(rs[0].text, /Score \d+\/100/);

  // Napkin-style suggestions: several diagrams for the same ideas, one sheet.
  const sv = await call('suggest_visuals', { id, items: ['Sample: collect blood', 'Spin: separate plasma', 'Assay: measure glucose', 'Report: compare with range'] });
  assert.match(sv[0].text, /process/); assert.equal(sv[1].type, 'image');

  // Colour-blind check: red and green bars that look alike for deuteranopes.
  await call('edit_design', { id, operations: [{ op: 'update_element', id: 'ch', set: { colors: ['#d62728', '#2ca02c', '#1f77b4'], highlight: '' } }] });
  const au = await call('audit_design', { id });
  assert.match(au[0].text, /daltonismo/i, 'colour-blind warning');

  fs.copyFileSync(png, path.join(os.tmpdir(), 'canvi-export-test.png')); fs.copyFileSync(svgFile, path.join(os.tmpdir(), 'canvi-export-test.svg')); fs.copyFileSync(pdf, path.join(os.tmpdir(), 'canvi-export-test.pdf'));
  console.log('ok: SVG (text, gradient, inline icon), vector PDF with selectable text, image PDF, resize_design, suggest_visuals, colour-blind audit. Files in', os.tmpdir());
} finally { srv.kill(); }
