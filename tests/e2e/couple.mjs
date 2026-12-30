/**
 * End-to-end check for Couple Looks: launches the built app, imports the demo
 * portrait plus any photos in COUPLE_PHOTOS (a folder), and for each photo
 * applies the automatic look through the Develop panel, checks the couple
 * rules, makes the B&W version, and writes before/after screenshots.
 *
 *   npm run build && COUPLE_PHOTOS=/path/to/photos xvfb-run -a node tests/e2e/couple.mjs
 *
 * Output goes to tests/output/couple.
 */
import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..', '..');
const out = path.join(root, 'tests', 'output', 'couple');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'photostudio-couple-'));
const demoPortrait = path.join(root, 'resources', 'demo', 'portrait-study.jpg');
const extra = process.env.COUPLE_PHOTOS ? fs.readdirSync(process.env.COUPLE_PHOTOS).filter(f => /\.(jpe?g|png|tiff?|webp)$/i.test(f)).map(f => path.join(process.env.COUPLE_PHOTOS, f)) : [];

const results = [];
let failed = 0;
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); if (!ok) failed++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`); };

const electronPath = (await import('electron')).default;
const app = await electron.launch({
  executablePath: electronPath,
  args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', root],
  env: { ...process.env, PHOTOSTUDIO_TEST: '1', PHOTOSTUDIO_USER_DATA: userData },
  timeout: 60_000,
});
const page = await app.firstWindow();
page.on('pageerror', e => console.log('  [page error]', e.message));
await page.setViewportSize?.({ width: 1600, height: 1000 }).catch(() => {});
const L = (fn, arg) => page.evaluate(fn, arg);
const until = async (fn, arg, ms, label) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await L(fn, arg)) return; await page.waitForTimeout(400); }
  throw new Error(`Timed out waiting for ${label}`);
};
const viewer = () => page.locator('.center').first();

try {
  await page.waitForFunction(() => !!window.__photostudio, null, { timeout: 60_000 });
  const files = [demoPortrait, ...extra];
  await L(paths => window.__photostudio.api.startImport({ paths, recursive: false, mode: 'reference', skipDuplicates: true, keywords: [] }), files);
  await until(n => window.__photostudio.useLibrary.getState().photos.length >= n, files.length, 120_000, 'import');
  await page.waitForTimeout(1500);
  const photos = await L(() => window.__photostudio.useLibrary.getState().photos.map(p => ({ id: p.id, filename: p.filename })));
  await L(() => window.__photostudio.useApp.getState().setWorkspace('develop'));

  for (const p of photos) {
    const stem = path.basename(p.filename, path.extname(p.filename));
    await L(id => { window.__photostudio.useView.setState({ ready: false }); window.__photostudio.useLibrary.getState().setActive(id); }, p.id);
    await until(id => window.__photostudio.host().photo?.id === id && window.__photostudio.useView.getState().ready && window.__photostudio.useDevelop.getState().photoId === id, p.id, 60_000, p.filename);
    await page.waitForTimeout(1200);
    await viewer().screenshot({ path: path.join(out, `${stem}-0-before.png`) });

    const before = await L(() => window.__photostudio.useDevelop.getState().edit);
    // Drive the panel itself
    await page.getByTestId('couple-auto').click();
    await until(() => !!document.querySelector('[data-testid="couple-result"]'), null, 180_000, 'couple look');
    await page.waitForTimeout(1500);
    const st = await L(() => {
      const h = window.__photostudio, e = h.useDevelop.getState().edit;
      return { e, preset: h.useLibrary.getState().photos.find(x => x.id === h.useDevelop.getState().photoId)?.presetName, text: document.querySelector('[data-testid="couple-result"]')?.textContent };
    });
    const e = st.e;
    const names = e.masks.map(m => m.name);
    const isCine = e.effects.vignetteAmount === -18;
    check(`${p.filename}: look applied`, /Cinematic Story|Soft Film Romance/.test(st.preset ?? ''), `${st.preset}; ${st.text}`);
    check(`${p.filename}: exposure in range`, isCine ? Math.abs(e.exposure - before.exposure) <= 0.2001 : e.exposure - before.exposure >= 0.2999 && e.exposure - before.exposure <= 0.6001, `Δ ${(e.exposure - before.exposure).toFixed(2)} EV`);
    check(`${p.filename}: skin channel untouched`, e.hsl.orange.hue === 0 && e.hsl.orange.saturation === 0 && e.hsl.orange.luminance === 0);
    const face = e.masks.find(m => m.name === 'Couple · Face light');
    const bg = e.masks.find(m => m.name === 'Couple · Calm background');
    check(`${p.filename}: calm background mask`, !!bg && bg.adjust.saturation < 0, bg ? `sat ${bg.adjust.saturation}, ${bg.adjust.exposure} EV` : names.join(', '));
    check(`${p.filename}: soft face light 0.2–0.4 EV, brightness only`, !face || (face.adjust.exposure >= 0.2 && face.adjust.exposure <= 0.4 && face.adjust.saturation === 0 && face.adjust.temp === 0), face ? `+${face.adjust.exposure} EV` : 'no faces found');
    if (bg) check(`${p.filename}: background is reduced before faces are lifted`, names.indexOf(bg.name) < (face ? names.indexOf(face.name) : Infinity));
    await viewer().screenshot({ path: path.join(out, `${stem}-1-color.png`) });

    // B&W version
    const n0 = await L(() => window.__photostudio.useLibrary.getState().photos.length);
    await page.getByTestId('couple-bw').click();
    await until(n => window.__photostudio.useLibrary.getState().photos.length > n, n0, 120_000, 'B&W copy');
    await page.waitForTimeout(800);
    const copy = await L(async () => {
      const h = window.__photostudio;
      const ps = h.useLibrary.getState().photos;
      const c = ps.reduce((a, b) => (b.id > a.id ? b : a));
      return { id: c.id, edit: await h.api.getEdit(c.id), name: c.copyName };
    });
    check(`${p.filename}: B&W virtual copy`, copy.edit?.saturation === -100 && copy.edit.masks.some(m => m.name.startsWith('Couple · ')), `${copy.name}, ${copy.edit?.masks.length} masks`);
    await L(id => { window.__photostudio.useView.setState({ ready: false }); window.__photostudio.useLibrary.getState().setActive(id); }, copy.id);
    await until(id => window.__photostudio.useView.getState().ready && window.__photostudio.useDevelop.getState().photoId === id, copy.id, 60_000, 'copy');
    await page.waitForTimeout(1500);
    await viewer().screenshot({ path: path.join(out, `${stem}-2-bw.png`) });

    // Manual choice of the other look
    await L(id => { window.__photostudio.useView.setState({ ready: false }); window.__photostudio.useLibrary.getState().setActive(id); }, p.id);
    await until(id => window.__photostudio.useView.getState().ready && window.__photostudio.useDevelop.getState().photoId === id, p.id, 60_000, p.filename);
    const other = isCine ? 'soft-film' : 'cinematic';
    await page.getByTestId(`couple-${other}`).click();
    await until(() => !!document.querySelector('[data-testid="couple-result"]'), null, 180_000, 'other look');
    await page.waitForTimeout(1500);
    const e2 = await L(() => window.__photostudio.useDevelop.getState().edit);
    check(`${p.filename}: switching looks replaces the couple masks`, e2.masks.filter(m => m.name.startsWith('Couple · ')).length === e.masks.filter(m => m.name.startsWith('Couple · ')).length, `${e2.masks.length} masks`);
    const d2 = e2.exposure - before.exposure;
    check(`${p.filename}: switching looks does not stack exposure`, other === 'cinematic' ? Math.abs(d2) <= 0.2001 : d2 >= 0.2999 && d2 <= 0.6001, `Δ ${d2.toFixed(2)} EV from the original`);
    await viewer().screenshot({ path: path.join(out, `${stem}-3-${other}.png`) });
  }
  await page.screenshot({ path: path.join(out, 'zz-app.png') });
} catch (err) {
  check('Couple e2e', false, err.stack ?? String(err));
  await page.screenshot({ path: path.join(out, 'zz-failure.png') }).catch(() => {});
} finally {
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(results, null, 2));
  await app.close().catch(() => {});
  fs.rmSync(userData, { recursive: true, force: true });
}
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
