/**
 * Edit Chat: plain-language edit instructions → ordinary PhotoStudio settings.
 *
 *   "make it warmer and a bit brighter, lift the shadows"
 *   "moody film look, darker sky, make the subject pop"
 *   "match the reference colours only, 70%"
 *
 * The parser runs on this computer (no network, no model download). It splits a
 * message into clauses, finds what each clause is about (the whole photo, the
 * sky, the subject, the background, a colour range) and how strongly, and turns
 * that into a list of operations. Global operations are applied here as pure
 * functions; masks, reference matching and auto enhance need the GPU and are run
 * by the renderer (src/renderer/services/editChat.ts). Every result is a normal,
 * editable set of sliders with one history entry.
 */
import { blendEdits, cloneEdit, defaultEdit, defaultLocal, HSL_CHANNELS, type CurvePoint, type EditParams, type HslChannel, type LocalAdjustments } from './edit';

export type ChatTarget = 'global' | 'subject' | 'sky' | 'background' | 'people';
export type LocalTarget = Exclude<ChatTarget, 'global'>;

export type GlobalKey =
  | 'exposure' | 'contrast' | 'highlights' | 'shadows' | 'whites' | 'blacks'
  | 'temp' | 'tint' | 'vibrance' | 'saturation'
  | 'clarity' | 'texture' | 'dehaze' | 'vignette' | 'grain' | 'sharpen' | 'noise'
  | 'skinSmoothing' | 'teethWhitening' | 'eyeEnhance' | 'faceLight';

export type LocalKey = keyof Pick<LocalAdjustments, 'exposure' | 'contrast' | 'highlights' | 'shadows' | 'whites' | 'blacks' | 'temp' | 'tint' | 'saturation' | 'vibrance' | 'texture' | 'clarity' | 'dehaze' | 'sharpness' | 'noise'>;

export const LOOKS = ['bw', 'sepia', 'film', 'moody', 'cinematic', 'airy', 'matte', 'golden', 'dramatic', 'pastel', 'vibrant', 'faded'] as const;
export type LookId = (typeof LOOKS)[number];

export const LOOK_LABEL: Record<LookId, string> = {
  bw: 'Black & white', sepia: 'Sepia', film: 'Film', moody: 'Moody', cinematic: 'Cinematic teal & orange', airy: 'Light & airy',
  matte: 'Matte', golden: 'Golden hour', dramatic: 'Dramatic', pastel: 'Soft pastel', vibrant: 'Vibrant', faded: 'Faded',
};

export type ChatOp =
  | { kind: 'undo' }
  | { kind: 'reset' }
  | { kind: 'auto'; strength: number }
  | { kind: 'reference'; mode: 'color' | 'full'; strength: number }
  | { kind: 'look'; look: LookId; strength: number }
  | { kind: 'adjust'; key: GlobalKey; delta?: number; value?: number }
  | { kind: 'hsl'; channels: HslChannel[]; prop: 'hue' | 'saturation' | 'luminance'; delta: number }
  | { kind: 'local'; target: LocalTarget; key: LocalKey; delta: number };

export interface ParsedInstruction {
  ops: ChatOp[];
  /** Clauses that produced no operation, for an honest "I didn't understand" reply. */
  unknown: string[];
  /** Things the user asked for that PhotoStudio cannot do (with an explanation). */
  notes: string[];
}

/* ------------------------------------------------------------------ tables */

/** Size of one "normal" step for each global setting. */
const GLOBAL_STEP: Record<GlobalKey, number> = {
  exposure: 0.4, contrast: 20, highlights: 30, shadows: 30, whites: 15, blacks: 15,
  temp: 600, tint: 12, vibrance: 25, saturation: 20,
  clarity: 20, texture: 20, dehaze: 20, vignette: 25, grain: 25, sharpen: 30, noise: 30,
  skinSmoothing: 40, teethWhitening: 40, eyeEnhance: 40, faceLight: 30,
};
const GLOBAL_RANGE: Record<GlobalKey, [number, number]> = {
  exposure: [-5, 5], contrast: [-100, 100], highlights: [-100, 100], shadows: [-100, 100], whites: [-100, 100], blacks: [-100, 100],
  temp: [2000, 50000], tint: [-150, 150], vibrance: [-100, 100], saturation: [-100, 100],
  clarity: [-100, 100], texture: [-100, 100], dehaze: [-100, 100], vignette: [0, 100], grain: [0, 100], sharpen: [0, 150], noise: [0, 100],
  skinSmoothing: [0, 100], teethWhitening: [0, 100], eyeEnhance: [0, 100], faceLight: [0, 100],
};
const LOCAL_STEP: Record<LocalKey, number> = {
  exposure: 0.5, contrast: 20, highlights: 30, shadows: 30, whites: 15, blacks: 15, temp: 25, tint: 12,
  saturation: 25, vibrance: 25, texture: 20, clarity: 25, dehaze: 25, sharpness: 30, noise: 30,
};

export const TARGET_LABEL: Record<LocalTarget, string> = { subject: 'Subject', sky: 'Sky', background: 'Background', people: 'People' };

/** Words that name each setting, most specific first. */
const KEY_WORDS: [RegExp, GlobalKey, LocalKey | null][] = [
  [/\b(exposure|exposed?|(?:under|over) ?exposed)\b/, 'exposure', 'exposure'],
  [/\b(highlights?|bright areas|brights)\b/, 'highlights', 'highlights'],
  [/\b(shadows?|dark areas|shadow detail)\b/, 'shadows', 'shadows'],
  [/\b(whites?|white point)\b/, 'whites', 'whites'],
  [/\b(blacks?|black point)\b/, 'blacks', 'blacks'],
  [/\b(contrast|contrasty)\b/, 'contrast', 'contrast'],
  [/\b(temperature|temp|white balance|wb)\b/, 'temp', 'temp'],
  [/\b(tint)\b/, 'tint', 'tint'],
  [/\b(vibrance)\b/, 'vibrance', 'vibrance'],
  [/\b(saturation|saturated?|saturate)\b/, 'saturation', 'saturation'],
  [/\b(clarity|local contrast)\b/, 'clarity', 'clarity'],
  [/\b(texture|details?)\b/, 'texture', 'texture'],
  [/\b(dehaze|haze|hazy|fog|foggy|mist)\b/, 'dehaze', 'dehaze'],
  [/\b(vignett(?:e|ing)|dark corners|corners)\b/, 'vignette', null],
  [/\b(grain|grainy)\b/, 'grain', null],
  [/\b(sharpen(?:ing)?|sharpness|sharp(?:er)?|crisp(?:er|ness)?|in focus)\b/, 'sharpen', 'sharpness'],
  [/\b(noise|noisy|denoise|grainy noise)\b/, 'noise', 'noise'],
];

const CHANNEL_WORDS: [RegExp, HslChannel[]][] = [
  [/\b(skin ?tones?|skin colou?r)\b/, ['orange']],
  [/\b(foliage|grass|leaves|trees|greenery|plants)\b/, ['green', 'yellow']],
  [/\b(water|ocean|sea|lake)\b/, ['aqua', 'blue']],
  [/\b(reds?)\b/, ['red']],
  [/\b(oranges?)\b/, ['orange']],
  [/\b(yellows?)\b/, ['yellow']],
  [/\b(greens?)\b/, ['green']],
  [/\b(aquas?|teals?|cyans?|turquoise)\b/, ['aqua']],
  [/\b(blues?)\b/, ['blue']],
  [/\b(purples?|violets?)\b/, ['purple']],
  [/\b(magentas?|pinks?)\b/, ['magenta']],
];

const UP = /\b(more|increase[ds]?|boost(?:ed)?|raise[ds]?|add|higher|up|lift(?:ed)?|open(?: up)?|stronger|strengthen|heavier|enhance[ds]?|bring out|bring up|push|extra|plus|deeper|intensify)\b|\+/;
const DOWN = /\b(less|reduce[ds]?|decrease[ds]?|lower(?:ed)?|down|remove[ds]?|drop|weaker|soften|softer|tone down|minus|recover|pull (?:back|down)|tame|no|without|fewer|cut|get rid of)\b/;

/* ------------------------------------------------------------------ parsing */

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Intensity multiplier from hedges and boosters ("a bit", "much", "really"). */
function intensity(c: string): number {
  if (/\b(tiny bit|touch|hint|smidge|very slightly|barely)\b/.test(c)) return 0.3;
  if (/\b(a bit|a little|slight(?:ly)?|little|subtle|subtly|gently?|somewhat|a tad|mild(?:ly)?|softly)\b/.test(c)) return 0.5;
  if (/\b(way|extremely|massively|hugely|super|a ton|heavily|strongly|drastically)\b/.test(c)) return 2.2;
  if (/\b(much|a lot|lots|very|really|quite|significantly|considerably|strong|heavy|so)\b/.test(c)) return 1.7;
  return 1;
}

/** An explicit number in the clause: "+20", "by 0.5", "-1 stop", "5600k", "70%". */
function numberIn(c: string): { n: number; signed: boolean; unit: string } | null {
  const m = c.match(/(^|[^\w.])([+\-−]?)\s?(\d+(?:\.\d+)?)\s?(%|percent|ev|stops?|k|kelvin)?(?![\w.])/);
  if (!m) return null;
  const sign = m[2] === '-' || m[2] === '−' ? -1 : 1;
  return { n: sign * Number(m[3]), signed: !!m[2], unit: (m[4] ?? '').toLowerCase() };
}

function direction(c: string): 1 | -1 | 0 {
  const down = DOWN.test(c), up = UP.test(c);
  if (down && !up) return -1;
  if (up && !down) return 1;
  if (up && down) return c.search(DOWN) < c.search(UP) ? -1 : 1;
  return 0;
}

function targetIn(c: string): LocalTarget | null {
  if (/\b(sky|skies|clouds?)\b/.test(c)) return 'sky';
  if (/\b(background|backdrop|bg|behind (?:him|her|them))\b/.test(c)) return 'background';
  if (/\b(people|everyone|group)\b/.test(c)) return 'people';
  if (/\b(subject|person|model|couple|bride|groom|him|her|them|man|woman|kid|child|baby|dog|cat|main object)\b/.test(c)) return 'subject';
  return null;
}

/** Normalize the text and protect phrases that contain clause separators. */
function normalize(text: string): string {
  return ` ${text.toLowerCase()} `
    .replace(/[’']/g, "'")
    .replace(/\b(black|b) ?(&|and|n) ?(white|w)\b|\bb\/w\b|\bblack-and-white\b|\bmonochrome\b|\bmono\b|\bgr[ae]yscale\b/g, ' bw ')
    .replace(/\bteal (?:&|and) orange\b|\borange (?:&|and) teal\b/g, ' cinematic ')
    .replace(/\bdark (?:&|and) moody\b/g, ' moody ')
    .replace(/\b(?:light|bright) (?:&|and) airy\b/g, ' airy ')
    .replace(/\bblack ?point\b/g, ' blackpoint ')
    .replace(/\bfilm(?:ic)? grain\b/g, ' grain ')
    .replace(/\s+/g, ' ');
}

const FILLER = /^(?:please|pls|can you|could you|would you|i want|i'd like|i would like|i need|make|give|let's|just|it|this|the|photo|picture|image|shot|me|to|a|an|look|be|it's|its|so|that|bit|some|ok|okay|thanks?|thank you|hi|hey|now|also|too|edit|for me|please do|do|go|with|of|in|on|is|more|less|very|really|little|slightly)\b/;

function isFiller(c: string) {
  let s = c.trim();
  for (let i = 0; i < 20 && s; i++) { const t = s.replace(FILLER, '').trim(); if (t === s) break; s = t; }
  return !s || /^[\s\W]*$/.test(s);
}

export function parseInstruction(text: string, opts: { hasReference: boolean }): ParsedInstruction {
  const ops: ChatOp[] = [];
  const unknown: string[] = [];
  const notes: string[] = [];
  const norm = normalize(text);

  // Message-level commands
  if (/\b(undo|go back|revert (?:that|the last|last)|take (?:that|it) back)\b/.test(norm) && norm.trim().split(' ').length <= 6) {
    return { ops: [{ kind: 'undo' }], unknown, notes };
  }
  if (/\b(reset|start (?:over|again|from scratch)|remove all (?:the )?edits|back to (?:the )?original|clear (?:all )?(?:the )?edits)\b/.test(norm)) ops.push({ kind: 'reset' });

  const clauses = norm
    .split(/(?:[,;!?\n]|\.(?!\d))+|\b(?:and then|then|and|also|plus|but|while|with)\b/)
    .map(s => s.trim())
    .filter(Boolean);

  let referenceAsked = false;
  let lastTarget: LocalTarget | null = null;

  // "darker and more dramatic sky": a short leading clause borrows the next clause's area
  const generic = /\b(it|photo|image|picture|everything|overall|whole|look|style)\b/;
  for (let i = clauses.length - 2; i >= 0; i--) {
    const next = targetIn(` ${clauses[i + 1]} `);
    if (next && !targetIn(` ${clauses[i]} `) && clauses[i].split(' ').length <= 2 && clauses[i + 1].split(' ').length <= 4 && !generic.test(` ${clauses[i]} `)) clauses[i] = `${clauses[i]} ${next}`;
  }

  for (const raw of clauses) {
    let c = ` ${raw} `;
    // "make the sky more blue and dramatic": a short follow-on clause keeps the previous clause's area
    if (lastTarget && !targetIn(c) && raw.split(' ').length <= 3 && !/\b(it|photo|image|picture|everything|overall|whole|look|style)\b/.test(c)) c = ` ${raw} ${lastTarget} `;
    lastTarget = targetIn(c);
    // "but only the colours": refines a reference match
    if (/^\s*(?:but )?(?:only|just) (?:the )?colou?rs?\s*$|^\s*colou?rs? only\s*$/.test(c)) {
      const ref = ops.find(o => o.kind === 'reference') as { mode: 'color' | 'full' } | undefined;
      if (ref) { ref.mode = 'color'; continue; }
    }
    // "keep my exposure", "keep the skin natural": constraints, not edits
    if (/^\s*(?:but )?(?:keep|leave|don't touch|do not touch|preserve)\b/.test(c)) {
      const ref = ops.find(o => o.kind === 'reference') as { mode: 'color' | 'full' } | undefined;
      if (ref && /\b(exposure|brightness|tones?|contrast|light)\b/.test(c)) ref.mode = 'color';
      continue;
    }
    // "not too much", "keep it subtle": soften the previous request
    if (/\b(not too (?:much|strong|far)|don't overdo|do not overdo|not overdone|keep it subtle|subtle please|but subtle)\b/.test(c)) {
      const last = ops[ops.length - 1] as any;
      if (last) { if ('strength' in last) last.strength *= 0.6; if (typeof last.delta === 'number') last.delta = last.key === 'exposure' ? Math.round(last.delta * 60) / 100 : Math.round(last.delta * 0.6); }
      continue;
    }
    const k = intensity(c);
    const num = numberIn(c);
    const pct = num && (num.unit === '%' || num.unit === 'percent') ? clamp(num.n / 100, 0, 1.5) : null;
    const before = ops.length;
    if (/\b(reset|start (?:over|again|from scratch)|remove all|back to (?:the )?original|clear)\b/.test(c)) continue;
    // A bare strength ("70%", "at 50 percent strength") refines the previous look / reference / auto
    const bare = c.match(/^\s*(?:at |with |about |around )?(\d+(?:\.\d+)?)\s?(?:%|percent)\s*(?:strength|intensity|amount|opacity)?\s*$/);
    if (bare) {
      const last = [...ops].reverse().find(o => o.kind === 'reference' || o.kind === 'look' || o.kind === 'auto') as { strength: number } | undefined;
      if (last) { last.strength = (last.strength < 0 ? -1 : 1) * clamp(Number(bare[1]) / 100, 0, 1.5); continue; }
    }

    /* Reference photos */
    if (/\b(references?|ref|attached|this (?:one|look|style|grade|vibe)|these (?:photos|images|pictures)|like (?:this|these|the (?:photo|image|one)s?)|same (?:look|style|colou?rs?|grade|grading|vibe|feel|tones?|mood)|match(?:ing)?|copy|similar)\b/.test(c)) {
      referenceAsked = true;
      if (opts.hasReference) {
        const colorOnly = /\b(colou?rs? only|only (?:the )?colou?rs?|just (?:the )?colou?rs?|colou?r grade only|keep (?:my |the )?(?:exposure|brightness|tones?))\b/.test(c);
        ops.push({ kind: 'reference', mode: colorOnly ? 'color' : 'full', strength: pct ?? clamp(k, 0.3, 1.5) });
      } else {
        notes.push('Attach a reference photo with the paperclip (or drop one onto the chat) and I will match its look.');
      }
      continue;
    }

    /* Auto */
    if (/\b(auto(?:matic(?:ally)?)?(?: enhance| fix| tone| adjust)?|enhance it|fix it|fix (?:the|this) (?:photo|image|picture)|make it (?:look )?(?:good|better|nice)|improve(?: it)?|natural(?: look)?|clean(?: look| edit)?|correct(?: it)?)\b/.test(c) && !/\b(skin|sky|subject|background)\b/.test(c)) {
      ops.push({ kind: 'auto', strength: pct ?? (k < 1 ? 0.5 : 0.75) });
      continue;
    }

    /* Looks */
    const lookMatch: [RegExp, LookId][] = [
      [/\b(sepia|warm bw|brown tone)\b/, 'sepia'],
      [/\bbw\b/, 'bw'],
      [/\b(film|analog(?:ue)?|vintage|retro|kodak|portra|35 ?mm)\b/, 'film'],
      [/\b(moody|gloomy|dark mood|brooding)\b/, 'moody'],
      [/\b(cinematic|movie|filmic|hollywood)\b/, 'cinematic'],
      [/\b(airy|light look|bright look|wedding look)\b/, 'airy'],
      [/\b(matte|lifted blacks|fade the blacks)\b/, 'matte'],
      [/\b(golden(?: hour)?|sunset|sunny)\b/, 'golden'],
      [/\b(dramatic|hdr|epic|intense)\b/, 'dramatic'],
      [/\b(pastel|dreamy|soft look)\b/, 'pastel'],
      [/\b(faded|washed out)\b/, 'faded'],
      [/\b(vibrant look|pop(?:py)?|punchy|vivid look|instagram)\b/, 'vibrant'],
    ];
    const target = targetIn(c);
    let lookHit = false;
    if (!target || target === 'subject' && /\b(look|style|grade|vibe|feel)\b/.test(c)) {
      for (const [re, look] of lookMatch) {
        if (!re.test(c)) continue;
        if (look === 'vibrant' && !/\b(look|style|whole|everything|photo|image|it)\b/.test(c) && /\b(subject|pop)\b/.test(c) && target) continue;
        if (direction(c) === -1 && /\b(less|remove|no|without|tone down)\b/.test(c)) {
          ops.push({ kind: 'look', look, strength: -(pct ?? 0.5 * k) });
        } else ops.push({ kind: 'look', look, strength: pct ?? clamp(k, 0.3, 1.5) });
        lookHit = true;
      }
    }
    if (lookHit) continue;

    /* Specific requests that are not sliders */
    if (/\b(blur|bokeh|out of focus|defocus)\b/.test(c)) {
      const t: LocalTarget = target === 'sky' ? 'sky' : 'background';
      ops.push({ kind: 'local', target: t, key: 'sharpness', delta: -100 }, { kind: 'local', target: t, key: 'clarity', delta: -60 * Math.min(1.5, k) }, { kind: 'local', target: t, key: 'texture', delta: -60 * Math.min(1.5, k) });
      notes.push(`PhotoStudio has no lens blur yet, so I softened the ${t} (sharpness, clarity and texture down) instead.`);
      continue;
    }
    if (/\b(crop|rotate|straighten|remove (?:the )?(?:person|object|people|spot|blemish)|heal|clone|erase|resize)\b/.test(c)) {
      notes.push(`I can't do “${raw.trim()}” from the chat yet. Use the Develop tools for crop, straighten and transform.`);
      continue;
    }

    /* Portrait tools */
    if (/\b(skin)\b/.test(c) && /\b(smooth|soft|retouch|clean|clear|blemish|even)\b/.test(c)) {
      ops.push({ kind: 'adjust', key: 'skinSmoothing', delta: (direction(c) === -1 ? -1 : 1) * GLOBAL_STEP.skinSmoothing * k });
      continue;
    }
    if (/\b(teeth|smile)\b/.test(c)) { ops.push({ kind: 'adjust', key: 'teethWhitening', delta: GLOBAL_STEP.teethWhitening * k }); continue; }
    if (/\b(eyes?)\b/.test(c)) { ops.push({ kind: 'adjust', key: 'eyeEnhance', delta: GLOBAL_STEP.eyeEnhance * k }); continue; }
    if (/\b(face|faces)\b/.test(c) && /\b(bright|light|lift|glow|darker|dark)\w*/.test(c)) {
      ops.push({ kind: 'adjust', key: 'faceLight', delta: (/\bdark/.test(c) ? -1 : 1) * GLOBAL_STEP.faceLight * k });
      continue;
    }

    /* Tint names before colour channels ("green tint", "too magenta") */
    if (/\b(tint|cast)\b/.test(c) || /\btoo (green|magenta|pink|purple|yellow|orange|warm|blue|cool|cold)\b/.test(c)) {
      const greenish = /\bgreen/.test(c), magentaish = /\b(magenta|pink|purple)/.test(c);
      const remove = /\b(remove|fix|less|too|reduce|get rid|correct)\b/.test(c);
      if (greenish || magentaish) {
        // Positive tint = magenta. Removing green means adding magenta.
        let s = greenish ? -1 : 1;
        if (remove) s = -s;
        ops.push(target ? { kind: 'local', target, key: 'tint', delta: s * LOCAL_STEP.tint * k } : { kind: 'adjust', key: 'tint', delta: s * GLOBAL_STEP.tint * k });
        continue;
      }
      if (/\b(yellow|orange|warm)\b/.test(c) && remove) { ops.push(target ? { kind: 'local', target, key: 'temp', delta: -LOCAL_STEP.temp * k } : { kind: 'adjust', key: 'temp', delta: -GLOBAL_STEP.temp * k }); continue; }
      if (/\b(blue|cool|cold)\b/.test(c) && remove) { ops.push(target ? { kind: 'local', target, key: 'temp', delta: LOCAL_STEP.temp * k } : { kind: 'adjust', key: 'temp', delta: GLOBAL_STEP.temp * k }); continue; }
    }

    /* Named settings: "lift the shadows", "contrast +15", "set exposure to 0.5", "highlights down a lot" */
    const channelsHere = CHANNEL_WORDS.some(([re]) => re.test(c));
    let named = KEY_WORDS.filter(([re]) => re.test(c));
    // "greens less saturated" is about the colour mixer, not global saturation
    if (channelsHere && named.every(([, gk]) => gk === 'saturation' || gk === 'vibrance')) named = [];
    if (named.length) {
      for (const [, gk, lk] of named) {
        let dir = direction(c);
        // Adjective directions for named settings
        if (!dir) {
          if (/\b(bright(?:er|en)?|lighter|lighten|warmer|warm|higher|stronger)\b/.test(c)) dir = 1;
          else if (/\b(dark(?:er|en)?|deeper|deepen|crush(?:ed)?|cooler|cool|colder|weaker|softer|recover)\b/.test(c)) dir = -1;
        }
        // Setting-specific idioms
        if (gk === 'blacks' && /\b(crush(?:ed)?|deeper|deepen|richer|rich|darker)\b/.test(c)) dir = -1;
        if (gk === 'blacks' && /\b(lift(?:ed)?|fade[ds]?|raise)\b/.test(c)) dir = 1;
        if (gk === 'highlights' && /\b(recover|blown|bring (?:back|down)|tame|save|too bright)\b/.test(c)) dir = -1;
        if (gk === 'shadows' && /\b(open|lift|recover|show|bring out|too dark)\b/.test(c)) dir = 1;
        if (gk === 'dehaze' && /\b(remove|reduce|less|cut|clear|fix)\b/.test(c)) dir = 1; // "remove haze" = more dehaze
        else if (gk === 'dehaze' && /\b(add|more)\b/.test(c)) dir = -1;
        if (gk === 'noise' && /\b(reduce|remove|less|fix|clean|denoise|get rid)\b/.test(c)) dir = 1;
        if (gk === 'noise' && /\b(denoise)\b/.test(c)) dir = 1;
        if (gk === 'exposure' && /\b(over ?exposed|too bright)\b/.test(c)) dir = -1;
        if (gk === 'exposure' && /\b(under ?exposed|too dark)\b/.test(c)) dir = 1;
        if (gk === 'temp' && /\b(warm(?:er)?|yellow(?:er)?|orange)\b/.test(c)) dir = 1;
        if (gk === 'temp' && /\b(cool(?:er)?|cold(?:er)?|blu(?:e|er))\b/.test(c)) dir = -1;
        if (!dir) dir = 1;

        const setTo = /\b(set|to|at)\b/.test(c) && num && !num.signed && !/\bby\b/.test(c);
        if (target && lk) {
          const step = LOCAL_STEP[lk];
          const useNum = num && !(pct != null && lk === 'exposure');
          const delta = useNum ? (num!.signed ? num!.n : dir * Math.abs(num!.n)) : dir * step * k;
          ops.push({ kind: 'local', target, key: lk, delta });
          continue;
        }
        let value: number | undefined;
        let delta: number | undefined;
        if (num && !(pct != null && gk === 'exposure')) {
          if (gk === 'temp' && Math.abs(num.n) >= 1500) value = Math.abs(num.n);
          else if (setTo) value = num.n;
          else delta = num.signed ? num.n : dir * Math.abs(num.n);
        } else delta = dir * GLOBAL_STEP[gk] * k;
        if (gk === 'vignette' && /\b(remove|no|without|get rid)\b/.test(c)) { value = 0; delta = undefined; }
        if (gk === 'grain' && /\b(remove|no|without|get rid)\b/.test(c)) { value = 0; delta = undefined; }
        ops.push({ kind: 'adjust', key: gk, delta, value });
        if (named.length > 1 && gk === 'temp') break;
      }
      continue;
    }

    /* Colour channels: "greens less saturated", "deeper blues", "make the reds pop" */
    const channels = [...new Set(CHANNEL_WORDS.filter(([re]) => re.test(c)).flatMap(([, ch]) => ch))];
    if (channels.length && !(target === 'sky' && /\bblu(?:e|er)\b/.test(c) && channels.length === 1 && channels[0] === 'blue')) {
      const dir = direction(c);
      if (/\b(bright(?:er|en)?|lighter|lighten)\b/.test(c)) ops.push({ kind: 'hsl', channels, prop: 'luminance', delta: 20 * k });
      else if (/\b(dark(?:er|en)?|deeper|deepen|richer|rich)\b/.test(c)) ops.push({ kind: 'hsl', channels, prop: 'luminance', delta: -20 * k }, { kind: 'hsl', channels, prop: 'saturation', delta: 10 * k });
      else if (/\b(muted?|mute|desaturate[ds]?|dull(?:er)?|calm(?:er)?|less|reduce|softer|tone down)\b/.test(c)) ops.push({ kind: 'hsl', channels, prop: 'saturation', delta: -30 * k });
      else if (/\b(remove|no|gone|get rid)\b/.test(c)) ops.push({ kind: 'hsl', channels, prop: 'saturation', delta: -100 });
      else if (/\b(toward|towards|shift|into|more like)\b/.test(c)) {
        // Hue shift toward a neighbouring colour: "shift greens toward yellow"
        const to = CHANNEL_WORDS.filter(([re]) => re.test(c.split(/toward|towards|into|more like|to\b/).slice(1).join(' ')));
        const toCh = to[0]?.[1][0];
        if (toCh) {
          const from = channels.filter(ch => ch !== toCh);
          const d = HSL_CHANNELS.indexOf(toCh) - HSL_CHANNELS.indexOf(from[0] ?? toCh);
          ops.push({ kind: 'hsl', channels: from.length ? from : channels, prop: 'hue', delta: Math.sign(d || 1) * 25 * k });
        }
      } else ops.push({ kind: 'hsl', channels, prop: 'saturation', delta: (dir === -1 ? -1 : 1) * 25 * k });
      continue;
    }

    /* Adjectives on the whole photo or a target */
    const push = (gk: GlobalKey, lk: LocalKey, sign: number, mult = 1) => {
      if (target) ops.push({ kind: 'local', target, key: lk, delta: sign * LOCAL_STEP[lk] * k * mult });
      else ops.push({ kind: 'adjust', key: gk, delta: sign * GLOBAL_STEP[gk] * k * mult });
    };
    const pushNum = (gk: GlobalKey, lk: LocalKey, sign: number) => {
      if (num && !pct && gk === 'exposure') { if (target) ops.push({ kind: 'local', target, key: lk, delta: sign * Math.abs(num.n) }); else ops.push({ kind: 'adjust', key: gk, delta: sign * Math.abs(num.n) }); }
      else push(gk, lk, sign);
    };
    if (/\b(bright(?:er|en)?|lighter|lighten|lift (?:it|the photo)|over ?expose|too dark|more light|light it up|illuminate)\b/.test(c)) pushNum('exposure', 'exposure', 1);
    if (/\b(dark(?:er|en)?|dim(?:mer)?|under ?expose|too bright|less light|deeper)\b/.test(c) && !/\bdark (?:mood|look)\b/.test(c)) pushNum('exposure', 'exposure', -1);
    if (/\b(warm(?:er)?|warm it up|cozier|cosier|yellow(?:er)?|orange(?:r)?)\b/.test(c)) push('temp', 'temp', 1);
    if (/\b(cool(?:er)?|cold(?:er)?|cool it down|blu(?:e|er)|icy)\b/.test(c)) { push('temp', 'temp', -1); if (target === 'sky') ops.push({ kind: 'local', target, key: 'saturation', delta: 20 * k }); }
    if (/\b(pop(?:s|py)?|stand out|punch(?:y|ier)?|crisper|more depth|3d|bolder)\b/.test(c)) {
      if (target) { push('exposure', 'exposure', 1, 0.5); push('clarity', 'clarity', 1, 0.8); push('contrast', 'contrast', 1, 0.6); }
      else { push('contrast', 'contrast', 1, 0.8); push('clarity', 'clarity', 1, 0.7); push('vibrance', 'vibrance', 1, 0.7); }
    }
    if (/\b(flat(?:ter)?|soft(?:er)?|gentle|less harsh|harsh)\b/.test(c) && !/\bskin\b/.test(c)) push('contrast', 'contrast', -1);
    if (/\b(colou?rful|vivid|vibrant|rich(?:er)? colou?rs?|more colou?r|saturated)\b/.test(c)) { push('vibrance', 'vibrance', 1); if (!target) push('saturation', 'saturation', 1, 0.25); }
    if (/\b(muted?|desaturate[ds]?|dull(?:er)?|less colou?r|washed|calm(?:er)? colou?rs?|subdued)\b/.test(c)) push('saturation', 'saturation', -1);
    if (/\b(clear(?:er)?|clarify)\b/.test(c)) push('dehaze', 'dehaze', 1, 0.7);
    if (/\b(dramatic|stormy|moody)\b/.test(c) && target) { push('contrast', 'contrast', 1); push('highlights', 'highlights', -1); push('dehaze', 'dehaze', 1, 0.6); push('exposure', 'exposure', -1, 0.4); }
    if (/\b(glow(?:ing|y)?|dreamy|soft glow)\b/.test(c)) { push('clarity', 'clarity', -1, 0.8); push('highlights', 'highlights', 1, 0.3); }

    if (ops.length === before && !isFiller(raw)) unknown.push(raw.trim());
  }

  // A message with references and nothing else ("edit like this") means: match the reference.
  if (opts.hasReference && !referenceAsked && !ops.some(o => o.kind === 'reference')) {
    const onlyFiller = clauses.every(isFiller) || ops.length === 0;
    if (onlyFiller) { ops.push({ kind: 'reference', mode: 'full', strength: 1 }); unknown.length = 0; }
  }

  const order: Record<ChatOp['kind'], number> = { undo: 0, reset: 1, auto: 2, reference: 3, look: 4, adjust: 5, hsl: 5, local: 6 };
  ops.sort((a, b) => order[a.kind] - order[b.kind]);
  return { ops, unknown, notes };
}

/* ------------------------------------------------------------------ applying */

const pts = (...xy: number[]): CurvePoint[] => { const o: CurvePoint[] = []; for (let i = 0; i < xy.length; i += 2) o.push({ x: xy[i], y: xy[i + 1] }); return o; };

/** Build the full-strength version of a look on top of an edit. */
export function lookEdit(base: EditParams, look: LookId): EditParams {
  const e = cloneEdit(base);
  const add = (k: 'exposure' | 'contrast' | 'highlights' | 'shadows' | 'whites' | 'blacks' | 'vibrance' | 'saturation', d: number) => {
    e[k] = k === 'exposure' ? clamp(Math.round((e[k] + d) * 100) / 100, -5, 5) : clamp(Math.round(e[k] + d), -100, 100);
  };
  const fx = (k: keyof EditParams['effects'], d: number, lo = -100, hi = 100) => { (e.effects as any)[k] = clamp(Math.round((e.effects as any)[k] + d), lo, hi); };
  const wheel = (k: 'shadows' | 'midtones' | 'highlights' | 'global', hue: number, sat: number, lum = 0) => { e.grading[k] = { hue, sat, lum }; };
  switch (look) {
    case 'bw':
      e.saturation = -100; e.vibrance = 0;
      add('contrast', 15); add('blacks', -8);
      e.hsl.orange.luminance = 12; e.hsl.red.luminance = 6; e.hsl.blue.luminance = -14;
      fx('clarity', 8);
      break;
    case 'sepia':
      e.saturation = -100; e.vibrance = 0;
      add('contrast', 8);
      wheel('global', 38, 22); wheel('shadows', 30, 18); wheel('highlights', 48, 10);
      e.curve.rgb = pts(0, 0.05, 0.5, 0.52, 1, 0.96);
      fx('grainAmount', 12, 0, 100);
      break;
    case 'film':
      add('contrast', 6); add('highlights', -20); add('shadows', 10); add('saturation', -8);
      e.curve.rgb = pts(0, 0.06, 0.22, 0.21, 0.5, 0.52, 0.8, 0.84, 1, 0.95);
      wheel('highlights', 45, 12); wheel('shadows', 195, 10);
      e.hsl.green.hue = 14; e.hsl.green.saturation = -25; e.hsl.yellow.saturation = -10;
      fx('grainAmount', 18, 0, 100); e.effects.grainSize = 25;
      break;
    case 'moody':
      add('exposure', -0.3); add('contrast', 10); add('highlights', -30); add('blacks', -10); add('saturation', -15); add('vibrance', -5);
      e.curve.rgb = pts(0, 0.04, 0.3, 0.26, 0.7, 0.7, 1, 0.94);
      wheel('shadows', 210, 12, -4); wheel('highlights', 40, 6);
      e.hsl.green.saturation = -30; e.hsl.green.luminance = -15; e.hsl.yellow.saturation = -15;
      fx('clarity', 10); fx('vignetteAmount', -20);
      break;
    case 'cinematic':
      add('contrast', 12); add('highlights', -20); add('shadows', 10); add('saturation', -5);
      wheel('shadows', 190, 28); wheel('highlights', 35, 22); e.grading.balance = -10;
      e.hsl.aqua.hue = -10; e.hsl.blue.hue = -12; e.hsl.orange.saturation = 8;
      fx('vignetteAmount', -12);
      break;
    case 'airy':
      add('exposure', 0.35); add('contrast', -12); add('highlights', -20); add('shadows', 30); add('whites', 10); add('saturation', -8); add('vibrance', 6);
      e.curve.rgb = pts(0, 0.04, 0.25, 0.28, 0.75, 0.79, 1, 1);
      wheel('highlights', 50, 5);
      e.hsl.green.saturation = -20; e.hsl.green.hue = 10; e.hsl.orange.luminance = 6;
      fx('clarity', -5);
      break;
    case 'matte':
      add('contrast', -8);
      e.curve.rgb = pts(0, 0.1, 0.25, 0.28, 0.75, 0.76, 1, 0.95);
      break;
    case 'faded':
      add('contrast', -15); add('saturation', -20);
      e.curve.rgb = pts(0, 0.12, 0.5, 0.52, 1, 0.92);
      break;
    case 'golden':
      e.wb = { ...e.wb, mode: 'custom', temp: clamp(Math.round(e.wb.temp + 900), 2000, 50000), tint: clamp(Math.round(e.wb.tint + 8), -150, 150) };
      add('vibrance', 12); add('highlights', -10);
      wheel('highlights', 45, 20); wheel('midtones', 35, 8);
      break;
    case 'dramatic':
      add('contrast', 25); add('highlights', -50); add('shadows', 35); add('blacks', -10);
      fx('clarity', 30); fx('texture', 15); fx('dehaze', 12); fx('vignetteAmount', -15);
      break;
    case 'pastel':
      add('contrast', -18); add('saturation', -15); add('vibrance', -5); add('highlights', -10); add('shadows', 15);
      e.curve.rgb = pts(0, 0.06, 0.5, 0.53, 1, 0.98);
      wheel('highlights', 330, 6); wheel('shadows', 200, 6);
      fx('clarity', -12);
      break;
    case 'vibrant':
      add('vibrance', 30); add('contrast', 10); add('saturation', 5);
      fx('clarity', 10); fx('dehaze', 5);
      break;
  }
  return e;
}

function applyAdjust(e: EditParams, key: GlobalKey, delta: number | undefined, value: number | undefined) {
  const [lo, hi] = GLOBAL_RANGE[key];
  const set = (cur: number) => clamp(value != null ? value : cur + (delta ?? 0), lo, hi);
  const r = (v: number) => (key === 'exposure' ? Math.round(v * 100) / 100 : Math.round(v));
  switch (key) {
    case 'exposure': case 'contrast': case 'highlights': case 'shadows': case 'whites': case 'blacks': case 'vibrance': case 'saturation':
      e[key] = r(set(e[key])); break;
    case 'temp': e.wb = { ...e.wb, mode: 'custom', temp: r(set(e.wb.temp)) }; break;
    case 'tint': e.wb = { ...e.wb, mode: 'custom', tint: r(set(e.wb.tint)) }; break;
    case 'clarity': case 'texture': case 'dehaze': e.effects[key] = r(set(e.effects[key])); break;
    // A "stronger" vignette darkens the corners: the slider goes negative.
    case 'vignette': e.effects.vignetteAmount = -r(set(Math.max(0, -e.effects.vignetteAmount))); break;
    case 'grain': e.effects.grainAmount = r(set(e.effects.grainAmount)); break;
    case 'sharpen': e.detail.sharpenAmount = r(set(e.detail.sharpenAmount)); break;
    case 'noise': e.detail.noiseReduction = r(set(e.detail.noiseReduction)); e.detail.colorNoiseReduction = Math.max(e.detail.colorNoiseReduction, Math.min(60, e.detail.noiseReduction)); break;
    case 'skinSmoothing': case 'teethWhitening': case 'eyeEnhance': case 'faceLight': e.portrait[key] = r(set(e.portrait[key])); break;
  }
}

/** Apply the operations that need no GPU work: looks, global sliders and the colour mixer. */
export function applyGlobalOps(edit: EditParams, ops: ChatOp[]): EditParams {
  let e = cloneEdit(edit);
  for (const op of ops) {
    if (op.kind === 'look') {
      const full = lookEdit(e, op.look);
      if (op.strength >= 0) e = blendEdits(e, full, clamp(op.strength, 0, 1.5));
      else e = blendEdits(e, full, clamp(op.strength, -1, 0)); // "less film" walks away from the look
      roundEdit(e);
    } else if (op.kind === 'adjust') applyAdjust(e, op.key, op.delta, op.value);
    else if (op.kind === 'hsl') {
      for (const ch of op.channels) {
        const lim = op.prop === 'hue' ? 100 : 100;
        e.hsl[ch] = { ...e.hsl[ch], [op.prop]: clamp(Math.round(e.hsl[ch][op.prop] + op.delta), -lim, lim) };
      }
    }
  }
  return e;
}

export function applyLocalOps(adjust: LocalAdjustments, ops: { key: LocalKey; delta: number }[]): LocalAdjustments {
  const a = { ...adjust };
  for (const op of ops) {
    const [lo, hi] = op.key === 'exposure' ? [-4, 4] : op.key === 'noise' ? [0, 100] : [-100, 100];
    const v = clamp(a[op.key] + op.delta, lo, hi);
    a[op.key] = op.key === 'exposure' ? Math.round(v * 100) / 100 : Math.round(v);
  }
  return a;
}

function roundEdit(e: EditParams) {
  for (const k of ['contrast', 'highlights', 'shadows', 'whites', 'blacks', 'vibrance', 'saturation'] as const) e[k] = Math.round(e[k]);
  e.exposure = Math.round(e.exposure * 100) / 100;
  e.wb.temp = Math.round(e.wb.temp); e.wb.tint = Math.round(e.wb.tint);
}

/** A fresh edit for "start over", keeping the photo's as-shot white balance. */
export function resetEdit(isRaw: boolean, asShot: { temp: number; tint: number }): EditParams {
  const d = defaultEdit(isRaw);
  d.wb = { mode: 'asShot', temp: asShot.temp, tint: asShot.tint };
  return d;
}

export const emptyLocal = defaultLocal;

/* ------------------------------------------------------------------ summary */

const sign = (v: number, digits = 0) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}`;
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

/** What changed, in slider terms: "Exposure +0.40", "Temperature 5500 K → 6100 K". */
export function summarizeEdit(prev: EditParams, next: EditParams): string[] {
  const out: string[] = [];
  const scalar = ['exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks', 'vibrance', 'saturation'] as const;
  for (const k of scalar) if (prev[k] !== next[k]) out.push(`${cap(k)} ${sign(next[k], k === 'exposure' ? 2 : 0)}`);
  if (prev.wb.temp !== next.wb.temp) out.push(`Temperature ${Math.round(prev.wb.temp)} K → ${Math.round(next.wb.temp)} K`);
  if (prev.wb.tint !== next.wb.tint) out.push(`Tint ${sign(next.wb.tint)}`);
  if (prev.wb.mode !== next.wb.mode && next.wb.mode === 'auto') out.push('Auto white balance');
  const fx: [keyof EditParams['effects'], string][] = [['clarity', 'Clarity'], ['texture', 'Texture'], ['dehaze', 'Dehaze'], ['vignetteAmount', 'Vignette'], ['grainAmount', 'Grain']];
  for (const [k, label] of fx) if (prev.effects[k] !== next.effects[k]) out.push(`${label} ${sign(next.effects[k] as number)}`);
  if (prev.detail.sharpenAmount !== next.detail.sharpenAmount) out.push(`Sharpening ${next.detail.sharpenAmount}`);
  if (prev.detail.noiseReduction !== next.detail.noiseReduction) out.push(`Noise reduction ${next.detail.noiseReduction}`);
  const pt: [keyof EditParams['portrait'], string][] = [['skinSmoothing', 'Skin smoothing'], ['teethWhitening', 'Teeth whitening'], ['eyeEnhance', 'Eye enhance'], ['faceLight', 'Face light']];
  for (const [k, label] of pt) if (prev.portrait[k] !== next.portrait[k]) out.push(`${label} ${next.portrait[k]}`);
  if (JSON.stringify(prev.curve) !== JSON.stringify(next.curve)) out.push('Tone curve');
  const hslParts: string[] = [];
  for (const ch of HSL_CHANNELS) {
    const a = prev.hsl[ch], b = next.hsl[ch];
    for (const p of ['hue', 'saturation', 'luminance'] as const) if (a[p] !== b[p]) hslParts.push(`${cap(ch)} ${p} ${sign(b[p])}`);
  }
  if (hslParts.length > 3) out.push(`Color mixer (${hslParts.length} sliders)`); else out.push(...hslParts);
  if (JSON.stringify(prev.grading) !== JSON.stringify(next.grading)) out.push('Color grading');
  if (JSON.stringify(prev.calibration) !== JSON.stringify(next.calibration)) out.push('Calibration');
  for (const m of next.masks) {
    const old = prev.masks.find(x => x.id === m.id);
    if (!old) { out.push(`New mask: ${m.name}${localSummary(defaultLocal(), m.adjust)}`); continue; }
    if (JSON.stringify(old.adjust) !== JSON.stringify(m.adjust)) out.push(`${m.name}${localSummary(old.adjust, m.adjust)}`);
  }
  for (const m of prev.masks) if (!next.masks.some(x => x.id === m.id)) out.push(`Removed mask: ${m.name}`);
  return out;
}

function localSummary(a: LocalAdjustments, b: LocalAdjustments): string {
  const parts: string[] = [];
  for (const k of Object.keys(b) as (keyof LocalAdjustments)[]) if (a[k] !== b[k]) parts.push(`${k} ${sign(b[k], k === 'exposure' ? 2 : 0)}`);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

/** Example prompts shown in an empty chat. */
export const CHAT_SUGGESTIONS = [
  'Make it warmer and a bit brighter',
  'Moody film look with a darker sky',
  'Make the subject pop and blur the background',
  'Black and white, high contrast',
  'Lift the shadows and recover the highlights',
  'Greens less saturated, deeper blues',
];

/* ------------------------------------------------------------------ Claude */

export const GLOBAL_KEYS = Object.keys(GLOBAL_STEP) as GlobalKey[];
export const LOCAL_KEYS = Object.keys(LOCAL_STEP) as LocalKey[];
export const LOCAL_TARGETS: LocalTarget[] = ['subject', 'sky', 'background', 'people'];

/**
 * JSON schema for Claude's answer (structured outputs). Flat on purpose: every
 * operation carries every field, and `kind` says which ones matter.
 */
export const CLAUDE_EDIT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['reply', 'ops'],
  properties: {
    reply: { type: 'string', description: 'One or two friendly sentences to the photographer about what you changed and why. No slider list (the app shows it).' },
    ops: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'key', 'target', 'look', 'channels', 'prop', 'amount', 'absolute', 'mode'],
        properties: {
          kind: { type: 'string', enum: ['undo', 'reset', 'auto', 'reference', 'look', 'adjust', 'hsl', 'local'] },
          key: { type: 'string', enum: ['', ...GLOBAL_KEYS, 'sharpness'] },
          target: { type: 'string', enum: ['', ...LOCAL_TARGETS] },
          look: { type: 'string', enum: ['', ...LOOKS] },
          channels: { type: 'array', items: { type: 'string', enum: [...HSL_CHANNELS] } },
          prop: { type: 'string', enum: ['', 'hue', 'saturation', 'luminance'] },
          amount: { type: 'number' },
          absolute: { type: 'boolean' },
          mode: { type: 'string', enum: ['', 'color', 'full'] },
        },
      },
    },
  },
} as const;

/** Units, ranges and steps, for Claude's instructions. */
export function claudeOpsGuide(): string {
  const g = GLOBAL_KEYS.map(k => `${k} (range ${GLOBAL_RANGE[k].join('..')}, typical step ${GLOBAL_STEP[k]})`).join('; ');
  const l = LOCAL_KEYS.map(k => `${k} (typical step ${LOCAL_STEP[k]})`).join('; ');
  return [
    'Operation kinds (fill unused fields with "", [], 0 or false):',
    '- adjust: global slider. key = one of the global keys, amount = change to add, or the final value when absolute = true. temp is Kelvin (e.g. +600 warmer, or absolute 6500). vignette and grain are 0..100 strengths (vignette darkens the corners). skinSmoothing, teethWhitening, eyeEnhance, faceLight are portrait tools 0..100.',
    `  Global keys: ${g}.`,
    '- hsl: colour mixer. channels = colour ranges, prop = hue | saturation | luminance, amount = change (-100..100; hue shifts toward the neighbouring colour, e.g. green +20 moves toward aqua).',
    '- local: adjustment inside an automatic AI mask. target = subject | sky | background | people, key = a local key, amount = change.',
    `  Local keys: ${l}. Local temp/tint are relative -100..100. There is no lens blur: approximate background blur with sharpness -100, clarity -60, texture -60 and say so.`,
    `- look: a built-in look on top of the current edit. look = ${LOOKS.join(' | ')}, amount = strength 0..1.5 (1 = normal, negative to tone an existing look down).`,
    '- reference: match the attached reference photos (only when references are attached). mode = full (tone + colour) or color (colour only, keep exposure and contrast), amount = strength 0..1.5.',
    '- auto: automatic enhance, amount = strength 0..1.',
    '- reset: start over from the original. undo: undo the previous edit (use alone).',
    'Operations run in this order: undo, reset, auto, reference, looks and global sliders, then masks. Prefer a few well-judged operations over many tiny ones. Hedges like "a bit" mean about half a typical step; "a lot" about double.',
  ].join('\n');
}

/** Turn Claude's raw operations into checked ChatOps (drops anything out of range or malformed). */
export function sanitizeClaudeOps(raw: unknown, hasReference: boolean): ChatOp[] {
  if (!Array.isArray(raw)) return [];
  const ops: ChatOp[] = [];
  const num = (v: unknown, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? clamp(v, lo, hi) : null);
  for (const o of raw.slice(0, 40) as any[]) {
    if (!o || typeof o !== 'object') continue;
    switch (o.kind) {
      case 'undo': return [{ kind: 'undo' }];
      case 'reset': ops.push({ kind: 'reset' }); break;
      case 'auto': ops.push({ kind: 'auto', strength: num(o.amount, 0, 1) || 0.75 }); break;
      case 'reference':
        if (hasReference) ops.push({ kind: 'reference', mode: o.mode === 'color' ? 'color' : 'full', strength: num(o.amount, 0, 1.5) || 1 });
        break;
      case 'look':
        if ((LOOKS as readonly string[]).includes(o.look)) { const s = num(o.amount, -1, 1.5); ops.push({ kind: 'look', look: o.look, strength: s == null || s === 0 ? 1 : s }); }
        break;
      case 'adjust': {
        if (!(GLOBAL_KEYS as string[]).includes(o.key)) break;
        const key = o.key as GlobalKey;
        const [lo, hi] = GLOBAL_RANGE[key];
        if (o.absolute) { const v = num(o.amount, lo, hi); if (v != null) ops.push({ kind: 'adjust', key, value: v }); }
        else { const span = hi - lo; const d = num(o.amount, -span, span); if (d) ops.push({ kind: 'adjust', key, delta: d }); }
        break;
      }
      case 'hsl': {
        const channels = (Array.isArray(o.channels) ? o.channels : []).filter((c: string) => (HSL_CHANNELS as readonly string[]).includes(c));
        const d = num(o.amount, -100, 100);
        if (channels.length && ['hue', 'saturation', 'luminance'].includes(o.prop) && d) ops.push({ kind: 'hsl', channels: [...new Set(channels)] as HslChannel[], prop: o.prop, delta: d });
        break;
      }
      case 'local': {
        if (!(LOCAL_TARGETS as string[]).includes(o.target)) break;
        const key = (o.key === 'sharpen' ? 'sharpness' : o.key) as LocalKey;
        if (!(LOCAL_KEYS as string[]).includes(key)) break;
        const d = key === 'exposure' ? num(o.amount, -4, 4) : num(o.amount, -100, 100);
        if (d) ops.push({ kind: 'local', target: o.target, key, delta: d });
        break;
      }
    }
  }
  const order: Record<ChatOp['kind'], number> = { undo: 0, reset: 1, auto: 2, reference: 3, look: 4, adjust: 5, hsl: 5, local: 6 };
  return ops.sort((a, b) => order[a.kind] - order[b.kind]);
}

/** Non-default settings of an edit, so Claude knows where the photo stands. */
export function describeCurrentEdit(e: EditParams, isRaw: boolean): string[] {
  const d = defaultEdit(isRaw);
  d.wb = { ...e.wb, mode: d.wb.mode };
  const out = summarizeEdit(d, e).filter(s => !s.startsWith('Temperature'));
  out.unshift(`White balance ${Math.round(e.wb.temp)} K, tint ${Math.round(e.wb.tint)} (${e.wb.mode})`);
  return out;
}
