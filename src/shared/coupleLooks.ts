/**
 * Couple photo reference looks.
 *
 * Three looks for couple and wedding photos, each a set of ordinary develop
 * settings, plus the rules every couple photo gets on top of its look:
 *
 *   A. Cinematic Story   (inspired by Joseph Radhik's work): rich reds, golds and
 *      jewel tones, deep but detailed shadows, warm highlights over neutral-cool
 *      shadows, soft vignette. For weddings, traditional outfits, palaces,
 *      dramatic light and wide candid scenes.
 *   B. Soft Film Romance (inspired by Jose Villa's work): bright and airy, low
 *      contrast, slightly lifted blacks, quiet greens, creamy warm skin, fine
 *      grain. For daylight, gardens, beaches, pastel outfits and gentle poses.
 *   C. Timeless B&W: deep blacks, clean whites, full midtone detail in skin.
 *      Offered as an extra version next to the colour edit.
 *
 * The looks are inspiration only: no photographer's images or presets are used,
 * and every number is a starting point to adjust by eye.
 *
 * Couple rules (applied as soft local masks, see `buildCoupleMasks`):
 *   - reduce distracting background colour before boosting the couple
 *   - brighten faces gently (+0.2 to +0.4 EV) with a soft mask
 *   - keep the couple the brightest part of the frame (background is pulled
 *     down by measurement, not guessed)
 *   - match skin tones to real life: no look shifts the hue, saturation or
 *     luminance of the orange (skin) channel, and the face mask changes only
 *     brightness, never colour, so no skin is lightened or recoloured.
 */
import { deepMerge, defaultEdit, defaultLocal, pickGroups, applyPartial, cloneEdit, uid, type EditParams, type SettingGroup, type CurvePoint, type Mask, type MaskComponent } from './edit';

export type CoupleLookId = 'cinematic' | 'soft-film' | 'bw';

type Over = { [K in keyof EditParams]?: any };

const pts = (...xy: number[]): CurvePoint[] => { const o: CurvePoint[] = []; for (let i = 0; i < xy.length; i += 2) o.push({ x: xy[i], y: xy[i + 1] }); return o; };
const wheel = (hue: number, sat: number, lum = 0) => ({ hue, sat, lum });
const hsl = (o: Record<string, [number, number, number]>) => Object.fromEntries(Object.entries(o).map(([k, [hue, saturation, luminance]]) => [k, { hue, saturation, luminance }]));

export const COUPLE_STYLE_GROUPS: SettingGroup[] = ['tone', 'presence', 'toneCurve', 'hsl', 'grading', 'effects', 'calibration'];

export interface CoupleLook {
  id: CoupleLookId;
  letter: 'A' | 'B' | 'C';
  name: string;
  inspiredBy: string | null;
  useFor: string;
  /** Exposure offset range in EV; the value is chosen per photo from its brightness. */
  exposureRange: [number, number];
  /** Global settings, written over neutral defaults. Exposure is set per photo. */
  over: Over;
  /** Background mask: colour reduction and a minimum darkening (EV). */
  background: { saturation: number; exposure: number };
}

export const COUPLE_LOOKS: Record<CoupleLookId, CoupleLook> = {
  cinematic: {
    id: 'cinematic', letter: 'A', name: 'Cinematic Story', inspiredBy: 'Joseph Radhik',
    useFor: 'Weddings, traditional outfits, palaces, dramatic light, wide scenes, candid emotion',
    exposureRange: [-0.2, 0.2],
    over: {
      contrast: 15, highlights: -50, shadows: 18, whites: 0, blacks: -15, vibrance: 6, saturation: 0,
      // Gentle S that keeps shadow detail (toe lifted slightly above the blacks slider)
      curve: { rgb: pts(0, 0, 0.22, 0.2, 0.5, 0.5, 0.78, 0.8, 1, 1) },
      // Rich reds, golds and jewel tones; orange (skin) untouched. Yellow luminance
      // drops a touch so gold zari and embroidery keep their detail.
      hsl: hsl({ red: [0, 8, 0], yellow: [-4, 8, -4], purple: [0, 8, 0], magenta: [0, 8, 0], green: [0, -10, 0], blue: [0, -6, 0] }),
      // Warm highlights, neutral to slightly cool shadows
      grading: { highlights: wheel(42, 12), shadows: wheel(215, 6), balance: 10, blending: 55 },
      // Texture keeps embroidery crisp; soft wide vignette draws the eye to the couple
      effects: { texture: 6, clarity: 4, vignetteAmount: -18, vignetteMidpoint: 40, vignetteFeather: 80, vignetteRoundness: 0, vignetteHighlights: 30 },
    },
    background: { saturation: -15, exposure: -0.1 },
  },
  'soft-film': {
    id: 'soft-film', letter: 'B', name: 'Soft Film Romance', inspiredBy: 'Jose Villa',
    useFor: 'Daylight, gardens, beaches, pastel outfits, gentle poses',
    exposureRange: [0.3, 0.6],
    over: {
      contrast: -10, highlights: -40, shadows: 32, whites: 4, blacks: 10, vibrance: 4, saturation: -4,
      // Slightly lifted blacks, soft roll-off in the whites
      curve: { rgb: pts(0, 0.06, 0.25, 0.28, 0.75, 0.77, 1, 0.98) },
      // Quiet greens (-20), softer aqua; orange (skin) untouched
      hsl: hsl({ green: [8, -20, 0], aqua: [0, -10, 0], yellow: [-4, -8, 0] }),
      // Creamy warm light from highlights into midtones
      grading: { highlights: wheel(45, 10), midtones: wheel(38, 4), shadows: wheel(40, 3), blending: 70 },
      // Fine grain, gentle local contrast
      effects: { clarity: -6, texture: -2, grainAmount: 12, grainSize: 18, grainRoughness: 40 },
    },
    background: { saturation: -20, exposure: 0 },
  },
  bw: {
    id: 'bw', letter: 'C', name: 'Timeless B&W', inspiredBy: null,
    useFor: 'Strong emotion, or distracting mixed-colour light. Made as an extra version next to the colour edit',
    exposureRange: [-0.1, 0.1],
    over: {
      // Deep blacks, clean whites, open midtones for skin detail
      contrast: 14, highlights: -15, shadows: 18, whites: 14, blacks: -22, saturation: -100,
      curve: { rgb: pts(0, 0, 0.2, 0.17, 0.5, 0.5, 0.82, 0.85, 1, 1) },
      // Orange (skin) luminance stays at 0 so skin keeps its real brightness in grey;
      // greens and blues sit slightly lower to keep backgrounds calm.
      hsl: hsl({ green: [0, 0, -10], blue: [0, 0, -10], aqua: [0, 0, -6] }),
      effects: { clarity: 4, texture: 2, grainAmount: 8, grainSize: 20, vignetteAmount: -12, vignetteFeather: 80 },
    },
    background: { saturation: 0, exposure: -0.1 },
  },
};

export const COUPLE_LOOK_ORDER: CoupleLookId[] = ['cinematic', 'soft-film', 'bw'];

/** Face brightening range from the brief, in EV. */
export const FACE_LIFT: [number, number] = [0.2, 0.4];
/** Mask names start with this, so the couple masks can be found and replaced. */
export const COUPLE_MASK_PREFIX = 'Couple · ';

/** The look's global settings as a complete partial edit (exposure excluded). */
export function coupleLookSettings(id: CoupleLookId): Partial<EditParams> {
  const full = deepMerge(defaultEdit(true), COUPLE_LOOKS[id].over) as EditParams;
  const s = pickGroups(full, COUPLE_STYLE_GROUPS);
  delete (s as any).exposure;
  return s;
}

/* ------------------------------------------------------------ choosing */

/** The measurements the chooser uses (a subset of the renderer's scene analysis). */
export interface CoupleSceneStats {
  /** Median perceptual lightness 0..1 */
  key: number;
  /** Mean OkLab chroma */
  chroma: number;
  /** Fraction of sky-like pixels */
  sky: number;
  /** Fraction of foliage */
  foliage: number;
  /** Mean OkLab b (warm > 0) */
  warmth: number;
  /** OkLab a/b distance between the colour of the lights and the shadows (0 = one light colour). */
  mixedLight: number;
}

export interface CoupleLookChoice {
  look: Exclude<CoupleLookId, 'bw'>;
  /** Plain-language reasons, for the UI */
  reasons: string[];
  /** Whether to suggest the B&W extra version */
  suggestBw: boolean;
  bwReason?: string;
}

/** Pick Cinematic Story or Soft Film Romance from the photo's light and colour. */
export function chooseCoupleLook(s: CoupleSceneStats): CoupleLookChoice {
  let cine = 0, soft = 0;
  const rc: string[] = [], rs: string[] = [];
  if (s.key < 0.42) { cine += 2; rc.push('low-key, dramatic light'); }
  else if (s.key > 0.55) { soft += 2; rs.push('bright daylight'); }
  if (s.warmth > 0.02 && s.chroma > 0.06) { cine += 2; rc.push('rich reds and golds'); }
  else if (s.warmth > 0.025) { cine += 1; rc.push('warm light'); }
  if (s.chroma < 0.055) { soft += 1; rs.push('soft, pastel colour'); }
  else if (s.chroma > 0.09) { cine += 1; rc.push('strong colour'); }
  if (s.foliage > 0.12) { soft += 2; rs.push('greenery'); }
  if (s.sky > 0.1) { soft += 1; rs.push('open sky'); }
  const look = cine > soft ? 'cinematic' : 'soft-film';
  const reasons = look === 'cinematic' ? rc : rs;
  const suggestBw = s.mixedLight > 0.05;
  return {
    look, reasons: reasons.length ? reasons : ['balanced light'], suggestBw,
    bwReason: suggestBw ? 'mixed-colour light in the frame' : undefined,
  };
}

/** Exposure offset for a look, chosen inside its range from the photo's brightness. */
export function lookExposure(id: CoupleLookId, key: number): number {
  const [lo, hi] = COUPLE_LOOKS[id].exposureRange;
  // Target a median lightness per look: cinematic a little lower, soft film airy.
  const target = id === 'cinematic' ? 0.46 : id === 'soft-film' ? 0.58 : 0.5;
  // OkLab L is close to a cube root of luminance, so ΔEV ≈ 3·log2(target/key)
  const ev = 3 * Math.log2(Math.max(0.05, target) / Math.max(0.05, key)) * 0.5;
  return Math.round(Math.max(lo, Math.min(hi, ev)) * 100) / 100;
}

/** Background darkening (EV, ≤ 0) that keeps the couple the brightest part of the frame. */
export function backgroundExposure(id: CoupleLookId, subjectL: number, backgroundL: number): number {
  const base = COUPLE_LOOKS[id].background.exposure;
  if (!(subjectL > 0) || !(backgroundL > 0)) return base;
  // Faces are lifted by the face mask, so allow the background to sit up to ~level with the couple.
  const over = 3 * Math.log2(backgroundL / subjectL);
  const ev = over > 0 ? -Math.min(0.7, over * 0.8 + 0.1) : base;
  return Math.round(Math.min(base, ev) * 100) / 100;
}

/** Face lift: lighter for already-bright faces, stronger for faces in shade. */
export function faceLift(faceL: number | null): number {
  const [lo, hi] = FACE_LIFT;
  if (faceL == null || !(faceL > 0)) return 0.3;
  const t = Math.max(0, Math.min(1, (0.72 - faceL) / 0.3));
  return Math.round((lo + (hi - lo) * t) * 100) / 100;
}

/* ------------------------------------------------------------ building */

/** Apply a look to an edit: style groups replaced, exposure offset added, other settings kept. */
export function buildCoupleLookEdit(base: EditParams, id: CoupleLookId, key: number, isRaw = true): EditParams {
  const e = applyPartial(cloneEdit(base), coupleLookSettings(id), 1, isRaw);
  e.exposure = Math.round((base.exposure + lookExposure(id, key)) * 100) / 100;
  return e;
}

export interface CoupleMaskRefs {
  /** People / couple bitmap */
  people?: string | null;
  /** Face (skin within faces) bitmap */
  face?: string | null;
  /** Background bitmap */
  background?: string | null;
}

export interface CoupleMaskOptions {
  backgroundExposure?: number;
  faceExposure?: number;
}

const ai = (target: 'people' | 'face' | 'background', ref: string, op: MaskComponent['op']): MaskComponent =>
  ({ id: uid('c'), type: 'ai', op, invert: false, target, ref, provider: 'couple-looks' });

/**
 * The couple masks for a look. Background colour is reduced first, then faces
 * are lifted. Faces are intersected with the people mask so warm background
 * surfaces (sand, wood, brick) are never treated as skin.
 */
export function buildCoupleMasks(id: CoupleLookId, refs: CoupleMaskRefs, opts: CoupleMaskOptions = {}): Mask[] {
  const look = COUPLE_LOOKS[id];
  const out: Mask[] = [];
  if (refs.background) {
    const adjust = { ...defaultLocal(), saturation: look.background.saturation, exposure: opts.backgroundExposure ?? look.background.exposure };
    out.push({ id: uid('m'), name: COUPLE_MASK_PREFIX + 'Calm background', visible: true, invert: false, density: 100, feather: 40, refine: 30, components: [ai('background', refs.background, 'add')], adjust });
  }
  if (refs.face) {
    const comps = [ai('face', refs.face, 'add')];
    if (refs.people) comps.push(ai('people', refs.people, 'intersect'));
    // Brightness only: no temperature, tint, saturation or hue change on skin.
    const adjust = { ...defaultLocal(), exposure: opts.faceExposure ?? 0.3 };
    out.push({ id: uid('m'), name: COUPLE_MASK_PREFIX + 'Face light', visible: true, invert: false, density: 100, feather: 70, refine: 20, components: comps, adjust });
  }
  return out;
}

/** Remove masks made by a previous couple look, keeping the user's own masks. */
export function withoutCoupleMasks(masks: Mask[]): Mask[] {
  return masks.filter(m => !m.name.startsWith(COUPLE_MASK_PREFIX));
}

/** Re-target existing couple masks for another look (used for the B&W version). */
export function retargetCoupleMasks(masks: Mask[], id: CoupleLookId): Mask[] {
  const look = COUPLE_LOOKS[id];
  return masks.filter(m => m.name.startsWith(COUPLE_MASK_PREFIX)).map(m => {
    const c = structuredClone(m);
    c.id = uid('m');
    c.components = c.components.map(x => ({ ...x, id: uid('c') }));
    if (c.name.endsWith('Calm background')) c.adjust.saturation = look.background.saturation;
    return c;
  });
}
