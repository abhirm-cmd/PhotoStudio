import { describe, it, expect } from 'vitest';
import { parseInstruction, applyGlobalOps, summarizeEdit, lookEdit, LOOKS } from '../../src/shared/editChat';
import { defaultEdit } from '../../src/shared/edit';

const parse = (t: string, hasReference = false) => parseInstruction(t, { hasReference });
const kinds = (t: string, r = false) => parse(t, r).ops.map(o => o.kind === 'adjust' ? `${o.key}` : o.kind === 'local' ? `${o.target}.${o.key}` : o.kind === 'look' ? `look:${o.look}` : o.kind === 'hsl' ? `hsl:${o.channels.join('+')}.${o.prop}` : o.kind);

describe('edit chat parser', () => {
  it('understands simple global requests with intensity', () => {
    const p = parse('make it warmer and a bit brighter');
    expect(kinds('make it warmer and a bit brighter')).toEqual(['temp', 'exposure']);
    const exp = p.ops.find(o => o.kind === 'adjust' && o.key === 'exposure') as any;
    expect(exp.delta).toBeCloseTo(0.2);
    expect(p.unknown).toEqual([]);
  });
  it('maps named settings with direction idioms', () => {
    const p = parse('lift the shadows and recover the highlights, crush the blacks');
    const d = Object.fromEntries(p.ops.map((o: any) => [o.key, o.delta]));
    expect(d.shadows).toBeGreaterThan(0);
    expect(d.highlights).toBeLessThan(0);
    expect(d.blacks).toBeLessThan(0);
  });
  it('reads explicit numbers', () => {
    const e = applyGlobalOps(defaultEdit(true), parse('exposure +0.7, contrast -15, set temperature to 6200k').ops);
    expect(e.exposure).toBeCloseTo(0.7);
    expect(e.contrast).toBe(-15);
    expect(e.wb.temp).toBe(6200);
  });
  it('targets the sky, subject and background with masks', () => {
    expect(kinds('darker sky')).toEqual(['sky.exposure']);
    expect(kinds('darker and more dramatic sky')[0]).toBe('sky.exposure');
    expect(kinds('add a little film grain and a vignette')).toEqual(['grain', 'vignette']);
    expect(kinds('make the subject pop')).toEqual(['subject.exposure', 'subject.clarity', 'subject.contrast']);
    expect(kinds('blur the background')).toEqual(['background.sharpness', 'background.clarity', 'background.texture']);
    expect(parse('blur the background').notes.length).toBe(1);
  });
  it('handles colour ranges', () => {
    expect(kinds('greens less saturated, deeper blues')).toEqual(['hsl:green.saturation', 'hsl:blue.luminance', 'hsl:blue.saturation']);
    const e = applyGlobalOps(defaultEdit(true), parse('greens less saturated').ops);
    expect(e.hsl.green.saturation).toBeLessThan(0);
    expect(e.saturation).toBe(0);
  });
  it('recognises looks', () => {
    expect(kinds('black and white, high contrast')).toEqual(['look:bw', 'contrast']);
    expect(kinds('moody film look with a darker sky')).toEqual(['look:film', 'look:moody', 'sky.exposure']);
    const bw = applyGlobalOps(defaultEdit(true), parse('black & white').ops);
    expect(bw.saturation).toBe(-100);
    for (const l of LOOKS) expect(JSON.stringify(lookEdit(defaultEdit(true), l))).not.toBe(JSON.stringify(defaultEdit(true)));
  });
  it('uses references when attached', () => {
    expect(kinds('edit it like this', true)).toEqual(['reference']);
    expect(kinds('', true)).toEqual(['reference']);
    const p = parse('match the reference colours only, 70%', true);
    expect(p.ops[0]).toMatchObject({ kind: 'reference', mode: 'color', strength: 0.7 });
    expect(kinds('match the reference but brighter', true)).toEqual(['reference', 'exposure']);
    expect(parse('match the reference').notes.length).toBe(1);
    expect(parse('edit it like this but only the colours, 80%', true).ops).toEqual([{ kind: 'reference', mode: 'color', strength: 0.8 }]);
  });
  it('supports undo, reset and auto', () => {
    expect(kinds('undo')).toEqual(['undo']);
    expect(kinds('start over and make it black and white')).toEqual(['reset', 'look:bw']);
    expect(kinds('auto enhance')).toEqual(['auto']);
  });
  it('reports what it did not understand', () => {
    expect(parse('make it brighter and frobnicate the wombat').unknown).toEqual(['frobnicate the wombat']);
  });
  it('summarizes changes in slider terms', () => {
    const a = defaultEdit(true);
    const b = applyGlobalOps(a, parse('brighter, warmer, more vignette').ops);
    const s = summarizeEdit(a, b);
    expect(s[0]).toBe('Exposure +0.40');
    expect(s.some(x => x.startsWith('Temperature 5500 K → 6100 K'))).toBe(true);
    expect(s.some(x => x.startsWith('Vignette −25'))).toBe(true);
  });
});

import { sanitizeClaudeOps, CLAUDE_EDIT_SCHEMA, describeCurrentEdit } from '../../src/shared/editChat';
describe('Claude answers', () => {
  const op = (o: any) => ({ kind: 'adjust', key: '', target: '', look: '', channels: [], prop: '', amount: 0, absolute: false, mode: '', ...o });
  it('keeps valid operations, clamps amounts and drops junk', () => {
    const ops = sanitizeClaudeOps([
      op({ kind: 'local', target: 'sky', key: 'exposure', amount: -9 }),
      op({ kind: 'adjust', key: 'temp', amount: 6500, absolute: true }),
      op({ kind: 'adjust', key: 'nonsense', amount: 5 }),
      op({ kind: 'hsl', channels: ['green', 'green', 'pink'], prop: 'saturation', amount: -30 }),
      op({ kind: 'look', look: 'film', amount: 0.6 }),
      op({ kind: 'reference', mode: 'color', amount: 0.8 }),
      'garbage',
    ], false);
    expect(ops).toEqual([
      { kind: 'look', look: 'film', strength: 0.6 },
      { kind: 'adjust', key: 'temp', value: 6500 },
      { kind: 'hsl', channels: ['green'], prop: 'saturation', delta: -30 },
      { kind: 'local', target: 'sky', key: 'exposure', delta: -4 },
    ]);
  });
  it('allows reference only with attachments and undo alone', () => {
    expect(sanitizeClaudeOps([op({ kind: 'reference', mode: 'full', amount: 1 })], true)).toEqual([{ kind: 'reference', mode: 'full', strength: 1 }]);
    expect(sanitizeClaudeOps([op({ kind: 'adjust', key: 'contrast', amount: 10 }), op({ kind: 'undo' })], false)).toEqual([{ kind: 'undo' }]);
  });
  it('schema requires every field so structured outputs accept it', () => {
    const item = CLAUDE_EDIT_SCHEMA.properties.ops.items;
    expect([...item.required].sort()).toEqual(Object.keys(item.properties).sort());
  });
  it('describes the current edit', () => {
    const e = defaultEdit(true); e.exposure = 0.5;
    expect(describeCurrentEdit(e, true)).toContain('Exposure +0.50');
  });
});
