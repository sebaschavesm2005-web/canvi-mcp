// Smoke test for search_assets, Iconify icons and on-demand fonts. Needs Chrome/Edge and internet.
// Run: node test/assets.test.mjs   (uses a temporary CANVI_DIR)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvi-test-'));
const srv = spawn(process.execPath, [path.join(here, '..', 'server.mjs')], { env: { ...process.env, CANVI_DIR: dir, CANVI_PORT: '8899' }, stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '', next = 1; const waiting = new Map();
srv.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m); } });
const rpc = (method, params) => new Promise(res => { const id = next++; waiting.set(id, res); srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
const call = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); if (r.error || r.result.isError) throw new Error(JSON.stringify(r.error || r.result.content)); return r.result.content; };

try {
  await rpc('initialize', {});
  const tools = (await rpc('tools/list', {})).result.tools.map(t => t.name);
  assert.ok(tools.includes('search_assets'));

  const ic = await call('search_assets', { kind: 'icons', query: 'célula', prefixes: 'healthicons,mdi', limit: 8 });
  assert.match(ic[0].text, /(healthicons|mdi):/); assert.equal(ic[1]?.type, 'image');

  const ft = await call('search_assets', { kind: 'fonts', query: 'fraunces' });
  assert.ok(JSON.parse(ft[1].text).some(f => f.family === 'Fraunces'));

  const cr = await call('create_design', { name: 'prueba', width: 600, height: 400, pages: [{ bg: '#ffffff', elements: [
    { id: 'ico', type: 'graphic', icon: 'lucide:microscope', x: 40, y: 40, w: 120, fill: '#0b6e4f' },
    { id: 'bad', type: 'graphic', icon: 'lucide:no-existe-xyz', x: 200, y: 40, w: 60 },
    { id: 't', type: 'text', text: 'Fraunces 700', font: 'Fraunces', weight: 700, size: 48, x: 40, y: 220, w: 520, color: '#111111' }] }] });
  const id = cr[0].text.match(/id: (\S+)/)[1];
  assert.match(cr[0].text, /icon bad: .*not found/); assert.doesNotMatch(cr[0].text, /font "Fraunces"/);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'designs', id + '.canvi.json'), 'utf8'));
  const g = saved.pages[0].elements.find(e => e.id === 'ico');
  assert.ok(g.svg.includes('<path') && g.svgW === 24 && g.h === 120, 'icon SVG stored in the design');

  const ph = await call('search_assets', { kind: 'photos', query: 'mitochondria', limit: 6 });
  const photos = JSON.parse(ph[1].text); assert.ok(photos.length > 0 && photos[0].credit && photos[0].src, 'photos with credit'); assert.equal(ph[2]?.type, 'image');
  await call('edit_design', { id, operations: [{ op: 'add_element', element: { id: 'foto', type: 'image', src: photos[0].src, credit: photos[0].credit, x: 300, y: 40, w: 200, h: 150 } }] });
  const withPhoto = JSON.parse(fs.readFileSync(path.join(dir, 'designs', id + '.canvi.json'), 'utf8')).pages[0].elements.find(e => e.id === 'foto');
  assert.match(withPhoto.src, /^data:image\//, 'remote photo embedded');
  assert.match((await call('audit_design', { id }))[0].text, /credito-foto/, 'audit asks for the credit');
  await call('edit_design', { id, operations: [{ op: 'add_element', element: { type: 'text', text: 'Foto: ' + photos[0].credit, size: 12, x: 300, y: 200, w: 280 } }] });
  assert.doesNotMatch((await call('audit_design', { id }))[0].text, /credito-foto/, 'credit found once visible');

  const ex = await call('export_design', { id, format: 'png' });
  const file = ex[0].text.split('\n')[1]; assert.ok(fs.statSync(file).size > 3000);
  fs.copyFileSync(file, path.join(os.tmpdir(), 'canvi-assets-test.png'));
  console.log('ok: search_assets icons + fonts + photos with credit, Iconify icon stored, Fraunces loaded, bad icon reported. Image:', path.join(os.tmpdir(), 'canvi-assets-test.png'));
} finally { srv.kill(); }
