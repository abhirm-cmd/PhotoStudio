import { describe, it, expect } from 'vitest';
import { defaultEdit } from '../../src/shared/edit';
import { BUILTIN_PRESETS } from '../../src/shared/builtinPresets';
import {
  COUPLE_LOOKS, COUPLE_LOOK_ORDER, buildCoupleLookEdit, buildCoupleMasks, chooseCoupleLook, lookExposure,
  backgroundExposure, faceLift, withoutCoupleMasks, retargetCoupleMasks, type CoupleSceneStats,
} from '../../src/shared/coupleLooks';

const scene = (o: Partial<CoupleSceneStats> = {}): CoupleSceneStats => ({ key: 0.5, chroma: 0.07, sky: 0, foliage: 0, warmth: 0, mixedLight: 0, ...o });

describe('couple reference looks', () => {
  it('stay inside the ranges from the brief', () => {
    const a = COUPLE_LOOKS.cinematic.over, b = COUPLE_LOOKS['soft-film'].over;
    expect(a.contrast).toBeGreaterThanOrEqual(10); expect(a.contrast).toBeLessThanOrEqual(20);
    expect(a.highlights).toBeGreaterThanOrEqual(-60); expect(a.highlights).toBeLessThanOrEqual(-40);
    expect(a.shadows).toBeGreaterThanOrEqual(10); expect(a.shadows).toBeLessThanOrEqual(25);
    expect(a.blacks).toBeGreaterThanOrEqual(-20); expect(a.blacks).toBeLessThanOrEqual(-10);
    expect(a.effects.vignetteAmount).toBeLessThan(0);
    expect(a.grading.highlights.hue).toBeGreaterThan(20); expect(a.grading.highlights.hue).toBeLessThan(70); // warm
    expect(b.contrast).toBeGreaterThanOrEqual(-15); expect(b.contrast).toBeLessThanOrEqual(-5);
    expect(b.highlights).toBeGreaterThanOrEqual(-50); expect(b.highlights).toBeLessThanOrEqual(-30);
    expect(b.shadows).toBeGreaterThanOrEqual(25); expect(b.shadows).toBeLessThanOrEqual(40);
    expect(b.blacks).toBeGreaterThan(0);
    expect(b.hsl.green.saturation).toBeGreaterThanOrEqual(-25); expect(b.hsl.green.saturation).toBeLessThanOrEqual(-15);
    expect(b.effects.grainAmount).toBeGreaterThanOrEqual(10); expect(b.effects.grainAmount).toBeLessThanOrEqual(15);
    expect(COUPLE_LOOKS.bw.over.saturation).toBe(-100);
    expect(COUPLE_LOOKS.bw.over.blacks).toBeLessThan(-10);
  });
  it('never change the skin (orange) channel', () => {
    for (const id of COUPLE_LOOK_ORDER) {
      const e = buildCoupleLookEdit(defaultEdit(true), id, 0.5);
      expect(e.hsl.orange).toEqual({ hue: 0, saturation: 0, luminance: 0 });
    }
  });
  it('choose exposure inside each look range', () => {
    for (const key of [0.05, 0.3, 0.5, 0.7, 0.95]) {
      const c = lookExposure('cinematic', key), s = lookExposure('soft-film', key);
      expect(c).toBeGreaterThanOrEqual(-0.2); expect(c).toBeLessThanOrEqual(0.2);
      expect(s).toBeGreaterThanOrEqual(0.3); expect(s).toBeLessThanOrEqual(0.6);
    }
    expect(lookExposure('soft-film', 0.3)).toBeGreaterThan(lookExposure('soft-film', 0.7));
  });
  it('add the exposure offset to the existing exposure and keep other settings', () => {
    const base = defaultEdit(true); base.exposure = 0.5; base.crop.angle = 3;
    const e = buildCoupleLookEdit(base, 'soft-film', 0.58);
    expect(e.exposure).toBeCloseTo(0.5 + lookExposure('soft-film', 0.58));
    expect(e.crop.angle).toBe(3);
  });
  it('pick Cinematic for dark, rich warm scenes and Soft Film for bright gardens', () => {
    expect(chooseCoupleLook(scene({ key: 0.32, warmth: 0.04, chroma: 0.1 })).look).toBe('cinematic');
    expect(chooseCoupleLook(scene({ key: 0.65, foliage: 0.3, chroma: 0.05 })).look).toBe('soft-film');
    expect(chooseCoupleLook(scene({ key: 0.6, sky: 0.25 })).look).toBe('soft-film');
    expect(chooseCoupleLook(scene({ mixedLight: 0.08 })).suggestBw).toBe(true);
    expect(chooseCoupleLook(scene()).suggestBw).toBe(false);
  });
  it('lift faces 0.2 to 0.4 EV and darken a background that outshines the couple', () => {
    for (const l of [null, 0.2, 0.5, 0.9]) { const f = faceLift(l); expect(f).toBeGreaterThanOrEqual(0.2); expect(f).toBeLessThanOrEqual(0.4); }
    expect(faceLift(0.3)).toBeGreaterThan(faceLift(0.8));
    expect(backgroundExposure('soft-film', 0.7, 0.6)).toBe(0);
    expect(backgroundExposure('soft-film', 0.6, 0.85)).toBeLessThan(-0.3);
    expect(backgroundExposure('cinematic', 0.6, 0.95)).toBeGreaterThanOrEqual(-0.7);
  });
  it('build a calm-background mask before a brightness-only face mask', () => {
    const m = buildCoupleMasks('soft-film', { people: 'p', face: 'f', background: 'b' }, { faceExposure: 0.3, backgroundExposure: -0.2 });
    expect(m.map(x => x.name)).toEqual(['Couple · Calm background', 'Couple · Face light']);
    expect(m[0].adjust.saturation).toBe(-20); expect(m[0].adjust.exposure).toBe(-0.2);
    const face = m[1];
    expect(face.adjust.exposure).toBe(0.3);
    for (const k of ['temp', 'tint', 'saturation', 'vibrance', 'hue', 'colorSat'] as const) expect(face.adjust[k]).toBe(0);
    expect(face.components.map(c => c.op)).toEqual(['add', 'intersect']);
    expect(face.feather).toBeGreaterThanOrEqual(50);
    const user = { ...m[0], name: 'My mask' };
    expect(withoutCoupleMasks([...m, user]).map(x => x.name)).toEqual(['My mask']);
    const bw = retargetCoupleMasks(m, 'bw');
    expect(bw[0].adjust.saturation).toBe(0); expect(bw[0].id).not.toBe(m[0].id);
  });
  it('ship as built-in presets', () => {
    const names = BUILTIN_PRESETS.filter(p => p.folder === 'Couple Reference Looks').map(p => p.name);
    expect(names).toEqual(['A · Cinematic Story', 'B · Soft Film Romance', 'C · Timeless B&W']);
  });
});
