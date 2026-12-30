/**
 * Edit Chat end-to-end: types instructions into the real chat box, attaches a
 * reference photo, and checks the resulting settings.
 *
 *   npm run build && xvfb-run -a node tests/e2e/chat.mjs
 */
import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const root = path.resolve(import.meta.dirname, '..', '..');
const out = path.join(root, 'tests', 'output', 'chat');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'photostudio-chat-'));
const demo = path.join(root, 'resources', 'demo');

let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`); };

// Stand-in for the Claude API: records the request and returns a fixed structured answer.
const seen = [];
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    const json = JSON.parse(body || '{}');
    seen.push({ url: req.url, headers: req.headers, json });
    const answer = { reply: 'I warmed the light and pulled the sky down so the sunset glows.', ops: [
      { kind: 'adjust', key: 'temp', target: '', look: '', channels: [], prop: '', amount: 450, absolute: false, mode: '' },
      { kind: 'local', key: 'highlights', target: 'sky', look: '', channels: [], prop: '', amount: -35, absolute: false, mode: '' },
    ] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_test', type: 'message', role: 'assistant', model: json.model, stop_reason: 'end_turn', stop_sequence: null,
      content: [{ type: 'text', text: JSON.stringify(answer) }], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
}).listen(0, '127.0.0.1');
await new Promise(r => fake.once('listening', r));
const fakeUrl = `http://127.0.0.1:${fake.address().port}`;

const electronPath = (await import('electron')).default;
const app = await electron.launch({
  executablePath: electronPath,
  args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', root],
  env: { ...process.env, PHOTOSTUDIO_TEST: '1', PHOTOSTUDIO_USER_DATA: userData, ANTHROPIC_API_KEY: 'sk-ant-test', ANTHROPIC_BASE_URL: fakeUrl },
  timeout: 60_000,
});
const page = await app.firstWindow();
page.on('pageerror', e => console.log('  [page error]', e.message));
page.on('console', m => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) console.log('  [renderer error]', m.text().slice(0, 300)); });
const shot = name => page.screenshot({ path: path.join(out, `${name}.png`) });
const L = (fn, arg) => page.evaluate(fn, arg);
const until = async (fn, arg, ms, label) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await L(fn, arg)) return Date.now() - t0; await page.waitForTimeout(300); }
  throw new Error(`Timed out waiting for ${label}`);
};
const lastReply = () => L(() => { const id = window.__photostudio.useDevelop.getState().photoId; const t = window.__photostudio.useEditChat.getState().threads[id] ?? []; return t[t.length - 1]; });
const say = async text => {
  await page.fill('.chat-input', text);
  await page.press('.chat-input', 'Enter');
  await until(() => !window.__photostudio.useEditChat.getState().busy, null, 120_000, `reply to “${text}”`);
  await page.waitForTimeout(900);
  return lastReply();
};

try {
  await page.waitForFunction(() => !!window.__photostudio, null, { timeout: 60_000 });
  await L(d => window.__photostudio.api.startImport({ paths: [d], recursive: true, mode: 'reference', skipDuplicates: true, keywords: [] }), demo);
  await until(() => window.__photostudio.api.queryPhotos({}).then(p => p.length >= 6 && p.every(x => x.thumbState !== 'pending')), null, 120_000, 'import');
  await L(() => window.__photostudio.useLibrary.getState().refresh());
  const photos = await L(() => window.__photostudio.api.queryPhotos({}));
  const coast = photos.find(p => p.filename === 'golden-coast.jpg');
  const portrait = photos.find(p => p.filename === 'portrait-study.jpg');

  // Open Edit Chat from the top bar
  await L(id => window.__photostudio.useLibrary.getState().setActive(id), coast.id);
  await page.click('.ws-tab:has-text("Edit Chat")');
  await until(id => window.__photostudio.host().photo?.id === id && window.__photostudio.useView.getState().ready && window.__photostudio.useDevelop.getState().photoId === id, coast.id, 60_000, 'coast in chat');
  await page.waitForTimeout(800);
  check('Edit Chat workspace opens with suggestions', await page.locator('.chat-suggestions .chip').count() > 3);
  await shot('01-chat-empty');

  let r = await say('make it warmer and a bit brighter, lift the shadows');
  let e = await L(() => window.__photostudio.useDevelop.getState().edit);
  check('Global instruction applied', e.exposure > 0.1 && e.shadows > 0 && e.wb.temp > 5500, `exposure ${e.exposure}, shadows ${e.shadows}, temp ${e.wb.temp} · ${r.changes.join(' | ')}`);
  const hist = await L(id => window.__photostudio.api.history(id), coast.id);
  check('One history entry per message', hist.some(h => h.label.startsWith('Edit Chat: make it warmer')), hist.map(h => h.label).join(' / '));

  r = await say('darker and more dramatic sky');
  e = await L(() => window.__photostudio.useDevelop.getState().edit);
  const sky = e.masks.find(m => m.name === 'Chat · Sky');
  check('Sky mask created from words', !!sky && sky.adjust.exposure < 0, sky ? JSON.stringify(sky.adjust) : r.text);
  await shot('02-chat-sky');

  r = await say('undo');
  e = await L(() => window.__photostudio.useDevelop.getState().edit);
  check('Undo from chat', !e.masks.some(m => m.name === 'Chat · Sky'), r.text);

  r = await say('frobnicate the wombat');
  check('Honest reply for unknown requests', r.status === 'info' && r.text.includes('frobnicate'), r.text.slice(0, 80));

  // Reference photo, attached the way the paperclip / drop does it
  await L(id => window.__photostudio.useLibrary.getState().setActive(id), portrait.id);
  await until(id => window.__photostudio.host().photo?.id === id && window.__photostudio.useView.getState().ready && window.__photostudio.useDevelop.getState().photoId === id, portrait.id, 60_000, 'portrait');
  await L(p => window.__photostudio.useEditChat.getState().addReference({ kind: 'file', path: p }), path.join(demo, 'teal-orange-reference.jpg'));
  await page.waitForTimeout(500);
  await page.fill('.chat-input', 'edit it like this but only the colours, 80%');
  await shot('03-chat-reference-attached');
  const g0 = await L(() => window.__photostudio.useDevelop.getState().edit.grading);
  await page.press('.chat-input', 'Enter');
  await until(() => !window.__photostudio.useEditChat.getState().busy, null, 180_000, 'reference reply');
  await page.waitForTimeout(1200);
  r = await lastReply();
  e = await L(() => window.__photostudio.useDevelop.getState().edit);
  check('Reference look matched', r.status === 'done' && JSON.stringify(e.grading) !== JSON.stringify(g0) && e.exposure === 0, `${r.text} · ${r.changes.join(' | ')}`);
  await shot('04-chat-reference-result');

  r = await say('add a little film grain and a vignette');
  e = await L(() => window.__photostudio.useDevelop.getState().edit);
  check('Follow-up edit stacks on the reference grade', e.effects.grainAmount > 0 && e.effects.vignetteAmount < 0, r.changes.join(' | '));
  await shot('05-chat-conversation');

  // Claude mode (against the local stand-in)
  await L(id => window.__photostudio.useLibrary.getState().setActive(id), coast.id);
  await until(id => window.__photostudio.useDevelop.getState().photoId === id && window.__photostudio.useView.getState().ready, coast.id, 60_000, 'coast again');
  await page.click('.chat-panel .seg button:has-text("Claude")');
  await page.waitForTimeout(600);
  const t0 = await L(() => window.__photostudio.useDevelop.getState().edit.wb.temp);
  r = await say('make it feel like a warm summer evening and tame that bright sky');
  e = await L(() => window.__photostudio.useDevelop.getState().edit);
  const req = seen[seen.length - 1]?.json;
  const imgs = (req?.messages?.at(-1)?.content ?? []).filter(b => b.type === 'image').length;
  check('Claude mode sends the photo and message', req?.model === 'claude-opus-5-6' && imgs === 1 && JSON.stringify(req).includes('warm summer evening') && req?.output_config?.format?.type === 'json_schema', `model ${req?.model}, images ${imgs}`);
  check('Claude answer applied as sliders and a sky mask', r.engine === 'claude' && e.wb.temp === t0 + 450 && e.masks.some(m => m.name === 'Chat · Sky' && m.adjust.highlights === -35), `${r.text} · ${r.changes.join(' | ')}`);
  await shot('06-chat-claude');
} catch (err) {
  failed++;
  console.log('✗ crashed:', err.message);
  await shot('error').catch(() => {});
} finally {
  await app.close();
  fake.close();
  console.log(failed ? `\n${failed} check(s) failed` : '\nAll chat checks passed');
  process.exit(failed ? 1 : 0);
}
