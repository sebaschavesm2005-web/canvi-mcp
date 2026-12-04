// Smoke test for export_design: image PDF (vector:false) with a real text layer, and editable PPTX. Needs Chrome/Edge; python with pypdf for the PDF text check.
// Run: node test/export.test.mjs   (uses a temporary CANVI_DIR)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvi-test-'));
const srv = spawn(process.execPath, [path.join(here, '..', 'server.mjs')], { env: { ...process.env, CANVI_DIR: dir, CANVI_PORT: '8896' }, stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '', next = 1; const waiting = new Map();
srv.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m); } });
const rpc = (method, params) => new Promise(res => { const id = next++; waiting.set(id, res); srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
const call = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); if (r.error || r.result.isError) throw new Error(JSON.stringify(r.error || r.result.content)); return r.result.content; };
// Reads the entries of a zip (stored or deflated) without dependencies.
function unzip(b) {
  const out = {}; let e = b.length - 22; while (b.readUInt32LE(e) !== 0x06054b50) e--;
  let p = b.readUInt32LE(e + 16);
  for (let n = b.readUInt16LE(e + 10); n--;) {
    const method = b.readUInt16LE(p + 10), size = b.readUInt32LE(p + 20), nl = b.readUInt16LE(p + 28), xl = b.readUInt16LE(p + 30), cl = b.readUInt16LE(p + 32), off = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + nl), start = off + 30 + b.readUInt16LE(off + 26) + b.readUInt16LE(off + 28), raw = b.subarray(start, start + size);
    out[name] = method === 8 ? zlib.inflateRawSync(raw) : raw; p += 46 + nl + xl + cl;
  }
  return out;
}

try {
  await rpc('initialize', {});
  const cr = await call('create_design', { name: 'export', width: 800, height: 450, pages: [
    { bg: '#ffffff', elements: [{ id: 'title', type: 'text', text: 'Mitocondria y ATP', font: 'Inter', weight: 700, size: 48, x: 40, y: 40, w: 700, color: '#111111' },
      { id: 'box', type: 'shape', shape: 'rrect', text: 'Ciclo de Krebs', x: 40, y: 200, w: 300, h: 120, fill: '#0b6e4f' },
      { id: 'ch', type: 'chart', kind: 'column', x: 420, y: 160, w: 340, h: 250 }] },
    { bg: '#f4f4f4', elements: [{ id: 't2', type: 'text', text: 'Segunda página & <prueba>', size: 40, x: 40, y: 40, w: 700 }] }] });
  const id = cr[0].text.match(/id: (\S+)/)[1];

  const pdf = (await call('export_design', { id, format: 'pdf', vector: false }))[0].text.split('\n')[1];
  const txt = execFileSync('python', ['-c', 'import sys,pypdf;print(chr(10).join(p.extract_text() for p in pypdf.PdfReader(sys.argv[1]).pages))', pdf], { encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  assert.match(txt, /Mitocondria y ATP/); assert.match(txt, /Ciclo de Krebs/); assert.match(txt, /Segunda página & <prueba>/);

  const pptx = (await call('export_design', { id, format: 'pptx' }))[0].text.split('\n')[1];
  const z = unzip(fs.readFileSync(pptx));
  for (const f of ['[Content_Types].xml', 'ppt/presentation.xml', 'ppt/slides/slide1.xml', 'ppt/slides/slide2.xml', 'ppt/media/bg1.png']) assert.ok(z[f], f);
  const s1 = z['ppt/slides/slide1.xml'].toString();
  assert.match(s1, /<a:t>Mitocondria y ATP<\/a:t>/); assert.match(s1, /<a:t>Ciclo de Krebs<\/a:t>/); assert.match(z['ppt/slides/slide2.xml'].toString(), /Segunda página &amp; &lt;prueba&gt;/);
  fs.copyFileSync(pptx, path.join(os.tmpdir(), 'canvi-export-test.pptx'));
  console.log('ok: PDF text layer and PPTX with editable text. Files:', pdf, pptx);
} finally { srv.kill(); }
