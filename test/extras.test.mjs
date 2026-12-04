// Smoke test for brand kits, procedural backgrounds and equations. Needs Chrome/Edge and internet (MathJax from jsDelivr).
// Run: node test/extras.test.mjs   (uses a temporary CANVI_DIR)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { patternSvg, PATTERNS } from '../extras.mjs';

for (const kind of PATTERNS) { const a = patternSvg({ kind, seed: 3, colors: ['#ffffff', '#0b6e4f', '#f2b134'] }, 400, 300); assert.ok(a.startsWith('<svg') && a.endsWith('</svg>'), kind); assert.equal(a, patternSvg({ kind, seed: 3, colors: ['#ffffff', '#0b6e4f', '#f2b134'] }, 400, 300), `${kind} repeats with the same seed`); }

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvi-test-'));
const srv = spawn(process.execPath, [path.join(here, '..', 'server.mjs')], { env: { ...process.env, CANVI_DIR: dir, CANVI_PORT: '8897' }, stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '', next = 1; const waiting = new Map();
srv.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m); } });
const rpc = (method, params) => new Promise(res => { const id = next++; waiting.set(id, res); srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
const call = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); if (r.error || r.result.isError) throw new Error(JSON.stringify(r.error || r.result.content)); return r.result.content; };
const saved = id => JSON.parse(fs.readFileSync(path.join(dir, 'designs', id + '.canvi.json'), 'utf8'));

try {
  await rpc('initialize', {});
  const logo = path.join(dir, 'logo.svg'); fs.writeFileSync(logo, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="#0b6e4f"/></svg>');
  await call('brand_kit', { palette: ['#fbfaf7', '#0b6e4f', '#f2b134'], headFont: 'Fraunces', bodyFont: 'Inter', logo });
  const cr = await call('create_design', { name: 'extras', width: 800, height: 600, pages: [{ bg: '#fbfaf7', elements: [
    { id: 'title', type: 'text', text: 'Energía libre', size: 56, weight: 700, x: 40, y: 30, w: 700 },
    { id: 'body', type: 'text', text: 'Cuerpo', size: 24, x: 40, y: 120, w: 700 },
    { id: 'eq', type: 'math', tex: String.raw`\Delta G = \Delta H - T\Delta S`, size: 48, color: '#0b6e4f', x: 40, y: 200 },
    { id: 'logo', type: 'image', src: 'brand:default', x: 700, y: 520, w: 60, h: 60 }] }] });
  const id = cr[0].text.match(/id: (\S+)/)[1]; let d = saved(id), el = n => d.pages[0].elements.find(e => e.id === n);
  assert.deepEqual(d.palette, ['#fbfaf7', '#0b6e4f', '#f2b134']); assert.equal(el('title').font, 'Fraunces'); assert.equal(el('body').font, 'Inter');
  assert.equal(el('eq').type, 'image'); assert.match(el('eq').src, /^data:image\/svg\+xml/); assert.ok(el('eq').w > 150 && el('eq').h > 20, 'equation sized'); assert.equal(el('eq').tex, String.raw`\Delta G = \Delta H - T\Delta S`);
  assert.match(el('logo').src, /^data:image\/svg\+xml/);

  await call('edit_design', { id, operations: [{ op: 'set_page', page: 0, pattern: { kind: 'topo', seed: 4 } }] });
  d = saved(id); assert.equal(d.pages[0].elements[0].id, 'bg-pattern-0'); assert.ok(d.pages[0].elements[0].locked);
  await call('edit_design', { id, operations: [{ op: 'resize_canvas', width: 1000, height: 600 }] });
  d = saved(id); assert.equal(d.pages[0].elements[0].w, 1000);
  const ex = await call('export_design', { id, format: 'png' }); const file = ex[0].text.split('\n')[1];
  fs.copyFileSync(file, path.join(os.tmpdir(), 'canvi-extras-test.png'));
  await call('edit_design', { id, operations: [{ op: 'set_page', page: 0, pattern: null }] }); assert.ok(!saved(id).pages[0].elements.some(e => e.id === 'bg-pattern-0'));
  console.log('ok: brand kit, logo, equation, procedural background. Image:', path.join(os.tmpdir(), 'canvi-extras-test.png'));
} finally { srv.kill(); }
