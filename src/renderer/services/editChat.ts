/**
 * Edit Chat runner: turns a parsed chat message into one undoable edit on the
 * open photo. Global sliders and looks come from the shared parser; masks for
 * the sky / subject / background, reference matching and auto enhance use the
 * same on-device engines as the Masking, Reference Grade and Auto Enhance tools.
 */
import { create } from 'zustand';
import { useDevelop } from '../store/develop';
import { useLibrary } from '../store/library';
import { host } from '../engine/host';
import { computeEnhance } from '../analysis/enhance';
import { fitGrade, gradedEdit, loadReferenceImage, describeLook, type LookStats, type ReferenceImage } from '../analysis/referenceGrade';
import { generateMask, NoResultError } from '../analysis/segmentation';
import '../analysis/neural';
import { MAX_MASKS } from '../engine/params';
import { blendEdits, cloneEdit, defaultLocal, uid, type EditParams, type Mask, type AiMaskTarget } from '@shared/edit';
import {
  parseInstruction, applyGlobalOps, applyLocalOps, resetEdit, summarizeEdit, sanitizeClaudeOps, describeCurrentEdit, LOOK_LABEL, TARGET_LABEL,
  type ChatOp, type LocalTarget, type LocalKey, type ParsedInstruction,
} from '@shared/editChat';
import type { Photo } from '@shared/types';
import { api } from '../api';
import { renderVersion } from '../workspaces/Compare';

export interface ChatReference extends ReferenceImage { id: string }

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  refs?: { id: string; label: string; url: string }[];
  /** Slider-level list of what changed */
  changes?: string[];
  /** History index right after this edit (so the newest edit can be undone from the chat) */
  historyIndex?: number;
  /** Who interpreted the message */
  engine?: 'claude' | 'local';
  status?: 'working' | 'done' | 'error' | 'info';
}

interface ChatState {
  /** Conversation per photo, kept for the session */
  threads: Record<number, ChatMessage[]>;
  /** References attached to the message being written */
  pending: ChatReference[];
  busy: boolean;
  loadingRefs: number;
  push(photoId: number, m: ChatMessage): void;
  patch(photoId: number, id: string, p: Partial<ChatMessage>): void;
  clear(photoId: number): void;
  addReference(src: { kind: 'file'; path: string } | { kind: 'photo'; photo: Photo }): Promise<void>;
  removeReference(id: string): void;
}

export const useEditChat = create<ChatState>((set, get) => ({
  threads: {},
  pending: [],
  busy: false,
  loadingRefs: 0,
  push: (photoId, m) => set(s => ({ threads: { ...s.threads, [photoId]: [...(s.threads[photoId] ?? []), m] } })),
  patch: (photoId, id, p) => set(s => ({ threads: { ...s.threads, [photoId]: (s.threads[photoId] ?? []).map(m => (m.id === id ? { ...m, ...p } : m)) } })),
  clear: photoId => set(s => ({ threads: { ...s.threads, [photoId]: [] } })),
  addReference: async src => {
    if (get().pending.length >= 4) throw new Error('Up to 4 reference photos per message.');
    set(s => ({ loadingRefs: s.loadingRefs + 1 }));
    try {
      const r = await loadReferenceImage(src);
      set(s => ({ pending: [...s.pending, { ...r, id: uid('ref') }] }));
    } finally { set(s => ({ loadingRefs: s.loadingRefs - 1 })); }
  },
  removeReference: id => set(s => ({ pending: s.pending.filter(r => r.id !== id) })),
}));

/** Average the measured look of several references (circular mean for hues). */
export function averageLooks(list: LookStats[]): LookStats {
  if (list.length === 1) return list[0];
  const n = list.length;
  const avg = (f: (s: LookStats) => number) => list.reduce((a, s) => a + f(s), 0) / n;
  const hueMean = (f: (s: LookStats) => number, w: (s: LookStats) => number) => {
    let x = 0, y = 0;
    for (const s of list) { const h = (f(s) * Math.PI) / 180; x += Math.cos(h) * w(s); y += Math.sin(h) * w(s); }
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  };
  const first = list[0];
  return {
    q: first.q.map((_, i) => avg(s => s.q[i])),
    medianLin: Math.exp(avg(s => Math.log(Math.max(1e-4, s.medianLin)))),
    contrast: avg(s => s.contrast),
    zones: first.zones.map((_, z) => ({ a: avg(s => s.zones[z].a), b: avg(s => s.zones[z].b), n: avg(s => s.zones[z].n) })),
    chroma: avg(s => s.chroma),
    chromaP90: avg(s => s.chromaP90),
    bands: first.bands.map((_, i) => ({
      share: avg(s => s.bands[i].share), chroma: avg(s => s.bands[i].chroma), L: avg(s => s.bands[i].L),
      hue: hueMean(s => s.bands[i].hue, s => s.bands[i].share + 1e-6),
    })),
    palette: list.flatMap(s => s.palette.map(p => ({ ...p, share: p.share / n }))).sort((a, b) => b.share - a.share).slice(0, 6),
    key: avg(s => s.key),
  };
}

const MASK_TARGET: Record<LocalTarget, AiMaskTarget> = { subject: 'subject', sky: 'sky', background: 'background', people: 'people' };
const maskName = (t: LocalTarget) => `Chat · ${TARGET_LABEL[t]}`;

/** Find the chat's mask for a target, or detect the area and create one. */
async function ensureMask(edit: EditParams, photoId: number, target: LocalTarget): Promise<Mask | string> {
  const existing = edit.masks.find(m => m.name === maskName(target));
  if (existing) return existing;
  if (edit.masks.length >= MAX_MASKS) return `this photo already has ${MAX_MASKS} masks`;
  const key = `ai:${photoId}:${MASK_TARGET[target]}:${uid()}`;
  try {
    const r = await generateMask(MASK_TARGET[target], key);
    const mask: Mask = {
      id: uid('m'), name: maskName(target), visible: true, invert: false, density: 100, feather: 0, refine: 0,
      components: [{ id: uid('c'), type: 'ai', op: 'add', invert: false, target: MASK_TARGET[target], ref: key, provider: r.engine }],
      adjust: defaultLocal(),
    };
    edit.masks.push(mask);
    return mask;
  } catch (e: any) {
    return e instanceof NoResultError ? e.message.replace(/\.$/, '') : `the ${target} could not be detected`;
  }
}

/** Portrait sliders need their skin / eyes / teeth layer for this photo. */
async function ensurePortraitLayer(photoId: number, kind: 'skin' | 'eyes' | 'teeth'): Promise<string | null> {
  const key = `ai:${photoId}:${kind}`;
  if (host().assets.has(key)) return null;
  try { await generateMask(kind, key); return null; }
  catch (e: any) { return e?.message ?? `${kind} detection failed`; }
}

export interface RunResult { reply: string; changes: string[]; status: ChatMessage['status']; historyIndex?: number; engine: 'claude' | 'local' }

const blobBytes = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer());
const ipcMessage = (e: any) => String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');

/** Ask Claude to interpret the message; it sees the photo as it looks now and the references. */
async function interpretWithClaude(photo: Photo, text: string, refs: ChatReference[], history: ChatMessage[]): Promise<{ parsed: ParsedInstruction; reply: string }> {
  const dev = useDevelop.getState();
  const url = await renderVersion(photo, dev.edit);
  try {
    const res = await api.claudeEditChat({
      text,
      history: history.filter(m => m.status !== 'working').map(m => ({ role: m.role, text: m.role === 'assistant' && m.changes?.length ? `${m.text}\n(Changed: ${m.changes.join('; ')})` : m.text })),
      photo: { jpeg: await blobBytes(url), filename: photo.filename, isRaw: dev.isRaw },
      current: describeCurrentEdit(dev.edit, dev.isRaw),
      references: await Promise.all(refs.map(async r => ({ label: r.label, jpeg: await blobBytes(r.url) }))),
    });
    return { parsed: { ops: sanitizeClaudeOps(res.ops, refs.length > 0), unknown: [], notes: [] }, reply: res.reply.trim() };
  } finally { URL.revokeObjectURL(url); }
}

/** Run one chat message against the open photo. */
export async function runChatMessage(photo: Photo, text: string, refs: ChatReference[], opts: { useClaude?: boolean; history?: ChatMessage[] } = {}): Promise<RunResult> {
  const dev = useDevelop.getState();
  if (dev.photoId !== photo.id || !host().renderer?.source) return { reply: 'The photo is still loading. Try again in a moment.', changes: [], status: 'error', engine: 'local' };
  let parsed: ParsedInstruction;
  let claudeReply = '';
  let engine: 'claude' | 'local' = 'local';
  const fallbackNote: string[] = [];
  if (opts.useClaude) {
    try {
      const r = await interpretWithClaude(photo, text, refs, opts.history ?? []);
      parsed = r.parsed; claudeReply = r.reply; engine = 'claude';
    } catch (e) {
      parsed = parseInstruction(text, { hasReference: refs.length > 0 });
      fallbackNote.push(`(${ipcMessage(e)} I used the built-in rules instead.)`);
    }
  } else parsed = parseInstruction(text, { hasReference: refs.length > 0 });
  const result = await applyParsed(photo, text, refs, parsed);
  if (engine === 'claude' && claudeReply) {
    // Claude's own words lead; our notes about masks that failed etc. follow.
    const extra = result.problems.join(' ');
    result.reply = [claudeReply, extra].filter(Boolean).join(' ');
    if (!result.changes.length && result.status !== 'done') result.status = 'info';
  }
  if (fallbackNote.length) result.reply = `${result.reply} ${fallbackNote.join(' ')}`;
  return { reply: result.reply, changes: result.changes, status: result.status, historyIndex: result.historyIndex, engine };
}

async function applyParsed(photo: Photo, text: string, refs: ChatReference[], parsed: ParsedInstruction): Promise<Omit<RunResult, 'engine'> & { problems: string[] }> {
  const dev = useDevelop.getState();
  const said: string[] = [];
  const problems: string[] = [...parsed.notes];
  const done = (r: Omit<RunResult, 'engine'>) => ({ ...r, problems });

  if (!parsed.ops.length) {
    const hint = parsed.unknown.length ? `I didn't understand “${parsed.unknown.join('”, “')}”.` : "I didn't find an edit in that message.";
    return done({
      reply: `${hint} Try things like “warmer and a bit brighter”, “darker sky”, “make the subject pop”, “moody film look”, “greens less saturated”, or attach a reference photo and say “edit it like this”.${problems.length ? ' ' + problems.join(' ') : ''}`,
      changes: [], status: 'info',
    });
  }

  if (parsed.ops[0].kind === 'undo') {
    if (dev.index <= 0) return done({ reply: 'There is nothing to undo.', changes: [], status: 'info' });
    const label = dev.history[dev.index].label;
    dev.undo();
    return done({ reply: `Undid “${label}”.`, changes: [], status: 'done' });
  }

  dev.commit();
  const before = cloneEdit(useDevelop.getState().edit);
  let e = cloneEdit(before);
  const globals: ChatOp[] = [];
  const locals = new Map<LocalTarget, { key: LocalKey; delta: number }[]>();

  for (const op of parsed.ops) {
    switch (op.kind) {
      case 'reset':
        e = resetEdit(dev.isRaw, dev.asShot);
        said.push('started over from the original');
        break;
      case 'auto': {
        const r = host().renderer!;
        const { edit: enhanced, notes } = computeEnhance(r, e, host().renderContext(e), dev.asShot, dev.isRaw);
        e = blendEdits(e, enhanced, op.strength);
        e.wb.mode = 'auto';
        for (const k of ['contrast', 'highlights', 'shadows', 'whites', 'blacks', 'vibrance', 'saturation'] as const) e[k] = Math.round(e[k]);
        e.exposure = Math.round(e.exposure * 100) / 100;
        said.push(`ran Auto Enhance at ${Math.round(op.strength * 100)}%${notes.length ? ` (${notes.join(', ')})` : ''}`);
        break;
      }
      case 'reference': {
        if (!refs.length) break;
        const stats = averageLooks(refs.map(r => r.stats));
        const fit = await fitGrade(photo, e, stats, op.mode);
        e = gradedEdit(e, fit.edit, op.strength, op.mode);
        const names = refs.length === 1 ? `“${refs[0].label}”` : `${refs.length} reference photos`;
        said.push(`matched the ${op.mode === 'color' ? 'colour' : 'tone and colour'} of ${names} at ${Math.round(op.strength * 100)}% (${describeLook(stats).slice(0, 3).join(', ').toLowerCase()})`);
        break;
      }
      case 'look':
        globals.push(op);
        said.push(op.strength < 0 ? `toned down the ${LOOK_LABEL[op.look].toLowerCase()} look` : `applied a ${LOOK_LABEL[op.look].toLowerCase()} look${op.strength !== 1 ? ` at ${Math.round(op.strength * 100)}%` : ''}`);
        break;
      case 'adjust': case 'hsl':
        globals.push(op);
        break;
      case 'local':
        if (!locals.has(op.target)) locals.set(op.target, []);
        locals.get(op.target)!.push({ key: op.key, delta: op.delta });
        break;
    }
  }

  // Looks and sliders in message order, after reset / auto / reference
  e = applyGlobalOps(e, globals);

  // Portrait layers for the portrait sliders
  const needs = new Set<'skin' | 'eyes' | 'teeth'>();
  for (const op of globals) if (op.kind === 'adjust') {
    if (op.key === 'skinSmoothing' || op.key === 'faceLight') needs.add('skin');
    if (op.key === 'eyeEnhance') needs.add('eyes');
    if (op.key === 'teethWhitening') needs.add('teeth');
  }
  for (const kind of needs) {
    const err = await ensurePortraitLayer(photo.id, kind);
    if (err) {
      problems.push(`${err.replace(/\.$/, '')}, so the ${kind} adjustment was skipped.`);
      if (kind === 'skin') { e.portrait.skinSmoothing = before.portrait.skinSmoothing; e.portrait.faceLight = before.portrait.faceLight; }
      if (kind === 'eyes') e.portrait.eyeEnhance = before.portrait.eyeEnhance;
      if (kind === 'teeth') e.portrait.teethWhitening = before.portrait.teethWhitening;
    }
  }

  // Masks for the sky / subject / background
  for (const [target, list] of locals) {
    const m = await ensureMask(e, photo.id, target);
    if (typeof m === 'string') { problems.push(`I couldn't select the ${target}: ${m}.`); continue; }
    m.adjust = applyLocalOps(m.adjust, list);
  }

  const changes = summarizeEdit(before, e);
  if (!changes.length) {
    return done({ reply: ['Nothing changed.', ...problems, parsed.unknown.length ? `I didn't understand “${parsed.unknown.join('”, “')}”.` : ''].filter(Boolean).join(' '), changes: [], status: 'info' });
  }

  const label = `Edit Chat: ${text.trim().slice(0, 48) || 'match reference'}${text.trim().length > 48 ? '…' : ''}`;
  useDevelop.getState().replaceEdit(e, label, refs.length ? { presetName: `Reference: ${refs[0].label}` } : undefined);
  host().requestRender();
  useLibrary.getState().patchPhotos([photo.id], { hasEdits: true });

  const parts: string[] = [];
  if (said.length) parts.push(cap(said.join(', then ')) + '.');
  else parts.push('Done. Here is what changed:');
  if (problems.length) parts.push(problems.join(' '));
  if (parsed.unknown.length) parts.push(`I skipped “${parsed.unknown.join('”, “')}” because I didn't understand it.`);
  return done({ reply: parts.join(' '), changes, status: 'done', historyIndex: useDevelop.getState().index });
}

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
