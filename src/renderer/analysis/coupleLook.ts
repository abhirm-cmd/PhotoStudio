/**
 * Couple Looks: apply one of the couple reference looks to the photo open in
 * Develop, with the couple rules on top (calmer background colour, soft face
 * light, couple kept the brightest part of the frame), and optionally make a
 * Timeless B&W virtual copy next to the colour edit.
 *
 * Everything runs on this computer and ends as ordinary, editable sliders and
 * masks. The numbers are starting points: the photo's own measurements pick
 * the exposure, face lift and background darkening inside the brief's ranges.
 */
import { host } from '../engine/host';
import { useDevelop } from '../store/develop';
import { useApp } from '../store/app';
import { useLibrary } from '../store/library';
import { api } from '../api';
import { cloneEdit, uid, type EditParams, type AiMaskTarget } from '@shared/edit';
import {
  COUPLE_LOOKS, buildCoupleLookEdit, buildCoupleMasks, chooseCoupleLook, withoutCoupleMasks, retargetCoupleMasks,
  backgroundExposure, faceLift, COUPLE_MASK_PREFIX, type CoupleLookId, type CoupleLookChoice, type CoupleMaskRefs,
} from '@shared/coupleLooks';
import { analyzeRender, type SceneAnalysis } from './enhance';
import { generateMask, NoResultError } from './segmentation';
import { MAX_MASKS } from '../engine/params';
import { refreshThumbnail } from '../services/offscreen';
import './neural';

export interface CoupleLookResult {
  look: CoupleLookId;
  choice: CoupleLookChoice | null;
  exposure: number;
  faceExposure: number | null;
  backgroundExposure: number | null;
  notes: string[];
  bwCopyId?: number;
}

let busy = false;
/** Exposure before and after the last couple look per photo, so switching looks doesn't stack exposure offsets. */
const lastExposure = new Map<number, { before: number; after: number }>();
function preLookExposure(photoId: number, e: EditParams): number {
  const l = lastExposure.get(photoId);
  return l && Math.abs(l.after - e.exposure) < 1e-6 && e.masks.some(m => m.name.startsWith(COUPLE_MASK_PREFIX)) ? l.before : e.exposure;
}
const listeners = new Set<(s: string | null) => void>();
export const onCoupleBusy = (fn: (s: string | null) => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const setBusy = (s: string | null) => listeners.forEach(f => f(s));

/** Measure the open photo for the look chooser. */
export function measureCouplePhoto(edit?: EditParams): SceneAnalysis | null {
  const h = host(), r = h.renderer;
  if (!r?.source) return null;
  const e = cloneEdit(edit ?? useDevelop.getState().edit);
  e.masks = withoutCoupleMasks(e.masks);
  return analyzeRender(r, e, h.renderContext(e));
}

export function recommendCoupleLook(): CoupleLookChoice | null {
  const a = measureCouplePhoto();
  return a ? chooseCoupleLook(a) : null;
}

/** Weighted mean lightness of the analysis image under a mask. */
function meanL(L: Float32Array, m: Float32Array, invert = false): number | null {
  let s = 0, w = 0;
  for (let i = 0; i < L.length; i++) { const k = invert ? 1 - m[i] : m[i]; if (k > 0.05) { s += L[i] * k; w += k; } }
  return w > L.length * 0.002 ? s / w : null;
}
/** Bright end (90th percentile) of the lightness under a mask: what draws the eye. */
function brightL(L: Float32Array, m: Float32Array): number | null {
  const v: number[] = [];
  for (let i = 0; i < L.length; i++) if (m[i] > 0.5) v.push(L[i]);
  if (v.length < L.length * 0.002) return null;
  v.sort((a, b) => a - b);
  return v[Math.floor(v.length * 0.9)];
}

async function detect(id: number, target: AiMaskTarget) {
  try { return await generateMask(target, `ai:${id}:couple-${target}:${uid()}`); }
  catch (e) { if (e instanceof NoResultError) return null; throw e; }
}

/** Generate the couple masks for the edit currently shown, and measure them. */
async function coupleMasks(photoId: number, look: CoupleLookId, notes: string[]) {
  setBusy('Finding the couple…');
  const people = await detect(photoId, 'people');
  setBusy('Finding faces…');
  const face = await detect(photoId, 'face');
  setBusy('Separating the background…');
  const background = await detect(photoId, 'background');

  let bgEv: number | null = null, faceEv: number | null = null;
  if (background && people) {
    const L = people.analysis.img.L;
    const subj = brightL(L, people.analysis.mask);
    const bg = brightL(L, background.analysis.mask);
    bgEv = backgroundExposure(look, subj ?? 0, bg ?? 0);
    if (bgEv < COUPLE_LOOKS[look].background.exposure) notes.push('pulled down a bright background so the couple stands out');
  } else if (background) bgEv = COUPLE_LOOKS[look].background.exposure;
  if (face) {
    const fm = face.analysis.mask;
    const m = people ? fm.map((v, i) => Math.min(v, people.analysis.mask[i])) : fm;
    faceEv = faceLift(meanL(face.analysis.img.L, m));
  }
  if (!people) notes.push('no couple was found, so only the global look was applied');
  else if (!face) notes.push('no faces were found, so faces were not lifted');
  const refs: CoupleMaskRefs = { people: people?.key, face: face ? face.key : null, background: background?.key };
  return { refs, bgEv, faceEv };
}

/**
 * Apply a couple look to the photo open in Develop.
 * `choice` 'auto' picks Cinematic Story or Soft Film Romance from the photo.
 */
export async function applyCoupleLook(choice: CoupleLookId | 'auto', opts: { bwVersion?: boolean } = {}): Promise<CoupleLookResult | null> {
  const h = host(), r = h.renderer;
  const dev = useDevelop.getState();
  const toast = useApp.getState().toast;
  if (!r?.source || dev.photoId == null) { toast({ kind: 'info', title: 'Open a photo first', body: 'Couple Looks work on the photo shown in Develop.' }); return null; }
  if (busy) return null;
  busy = true;
  const photoId = dev.photoId;
  const notes: string[] = [];
  try {
    setBusy('Reading the light…');
    await dev.commit();
    const base = cloneEdit(dev.edit);
    base.exposure = preLookExposure(photoId, base);
    base.masks = withoutCoupleMasks(base.masks);
    const a = analyzeRender(r, base, h.renderContext(base));
    const pick = choice === 'auto' ? chooseCoupleLook(a) : null;
    const look: CoupleLookId = pick?.look ?? (choice as CoupleLookId);

    // 1. Global look (masks off while we measure)
    const lookEdit = buildCoupleLookEdit(base, look, a.key, dev.isRaw);
    const userMasks = lookEdit.masks;
    useDevelop.getState().setEdit(() => ({ ...cloneEdit(lookEdit), masks: [] }));

    // 2. Couple rules: calmer background first, then soft face light
    const { refs, bgEv, faceEv } = await coupleMasks(photoId, look, notes);
    if (useDevelop.getState().photoId !== photoId) return null;
    const masks = buildCoupleMasks(look, refs, { backgroundExposure: bgEv ?? undefined, faceExposure: faceEv ?? undefined });
    const room = Math.max(0, MAX_MASKS - userMasks.length);
    if (masks.length > room) notes.push(`only ${room} mask slot${room === 1 ? '' : 's'} free, so some couple masks were left out`);
    const final: EditParams = { ...lookEdit, masks: [...userMasks, ...masks.slice(0, room)] };
    const label = `${COUPLE_LOOKS[look].letter} · ${COUPLE_LOOKS[look].name}`;
    useDevelop.getState().replaceEdit(final, `Couple Look: ${label}`, { presetName: label });
    lastExposure.set(photoId, { before: base.exposure, after: final.exposure });
    h.requestRender();

    const result: CoupleLookResult = { look, choice: pick, exposure: lookEdit.exposure - base.exposure, faceExposure: faceEv, backgroundExposure: bgEv, notes };
    if (opts.bwVersion && look !== 'bw') {
      const id = await makeBwVersion(final);
      if (id != null) result.bwCopyId = id;
    }
    const why = pick ? `Picked for ${pick.reasons.join(', ')}. ` : '';
    const extra = [
      faceEv != null ? `faces +${faceEv.toFixed(2)} EV` : null,
      bgEv != null && refs.background ? `background ${bgEv.toFixed(2)} EV, colour ${COUPLE_LOOKS[look].background.saturation}` : null,
    ].filter(Boolean).join(', ');
    toast({
      kind: 'success', title: `${label} applied`,
      body: `${why}${extra ? extra + '. ' : ''}${notes.length ? notes.join('; ') + '. ' : ''}${result.bwCopyId ? 'A B&W virtual copy was added. ' : ''}${pick?.suggestBw && !opts.bwVersion ? 'Try a B&W version too: ' + pick.bwReason + '. ' : ''}Adjust by eye; every change is a normal slider or mask.`,
    });
    return result;
  } catch (e: any) {
    console.warn('couple look failed', e);
    toast({ kind: 'error', title: 'Couple look failed', body: String(e?.message ?? e) });
    return null;
  } finally { busy = false; setBusy(null); }
}

/**
 * Make a Timeless B&W virtual copy of the open photo, next to its colour edit.
 * Reuses the photo's couple masks (or detects them), so the copy keeps the face
 * light and the calmer background.
 */
export async function makeBwVersion(from?: EditParams): Promise<number | null> {
  const dev = useDevelop.getState();
  const h = host(), r = h.renderer;
  const lib = useLibrary.getState();
  const photo = lib.photos.find(p => p.id === dev.photoId);
  if (!photo || !r?.source || dev.photoId == null) return null;
  const standalone = !from;
  if (standalone) { if (busy) return null; busy = true; }
  try {
    setBusy('Making the B&W version…');
    await dev.commit();
    const cur = cloneEdit(from ?? dev.edit);
    cur.exposure = preLookExposure(dev.photoId, cur);
    const a = analyzeRender(r, { ...cloneEdit(cur), masks: withoutCoupleMasks(cur.masks) }, h.renderContext(cur));
    let coupleMasks = retargetCoupleMasks(cur.masks, 'bw');
    const bw = buildCoupleLookEdit({ ...cur, masks: withoutCoupleMasks(cur.masks) }, 'bw', a.key, dev.isRaw);
    if (!coupleMasks.length) {
      const notes: string[] = [];
      const saved = cloneEdit(dev.edit);
      useDevelop.getState().setEdit(() => ({ ...cloneEdit(bw), masks: [] }));
      const m = await (async () => { try { return await coupleMasksFor(dev.photoId!, notes); } finally { useDevelop.getState().setEdit(() => saved); } })();
      coupleMasks = m;
    }
    bw.masks = [...bw.masks, ...coupleMasks].slice(0, MAX_MASKS);
    const label = `${COUPLE_LOOKS.bw.letter} · ${COUPLE_LOOKS.bw.name}`;
    const copyId = await api.virtualCopy(photo.id, 'B&W');
    await api.saveEdit(copyId, bw, { historyLabel: `Couple Look: ${label}`, presetName: label });
    await useLibrary.getState().refresh();
    const copy = useLibrary.getState().photos.find(p => p.id === copyId);
    if (copy) refreshThumbnail(copy).then(() => useLibrary.getState().bumpThumb(copyId)).catch(() => {});
    if (standalone) useApp.getState().toast({ kind: 'success', title: 'B&W version added', body: 'A virtual copy named "B&W" sits next to the colour edit, with the same face light and background masks.' });
    return copyId;
  } catch (e: any) {
    console.warn('B&W version failed', e);
    useApp.getState().toast({ kind: 'error', title: 'B&W version failed', body: String(e?.message ?? e) });
    return null;
  } finally { if (standalone) { busy = false; setBusy(null); } }
}

async function coupleMasksFor(photoId: number, notes: string[]) {
  const { refs, bgEv, faceEv } = await coupleMasks(photoId, 'bw', notes);
  return buildCoupleMasks('bw', refs, { backgroundExposure: bgEv ?? undefined, faceExposure: faceEv ?? undefined });
}

/** Whether the open photo already carries couple masks. */
export const hasCoupleMasks = (e: EditParams) => e.masks.some(m => m.name.startsWith(COUPLE_MASK_PREFIX));
