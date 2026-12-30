import React, { useEffect, useState } from 'react';
import { Heart, Sparkles, Film, Contrast, Clapperboard } from 'lucide-react';
import { useDevelop } from '../../store/develop';
import { Section } from '../../components/ui';
import { COUPLE_LOOKS, type CoupleLookId } from '@shared/coupleLooks';
import { applyCoupleLook, makeBwVersion, onCoupleBusy, recommendCoupleLook, type CoupleLookResult } from '../../analysis/coupleLook';

/**
 * Couple Looks: one-click reference looks for couple photos, with face light
 * and a calmer background added as soft masks. Pick one look per photo, or
 * per set by applying the same look while moving through the set.
 */
export function CoupleLooksPanel() {
  const photoId = useDevelop(s => s.photoId);
  const [busy, setBusy] = useState<string | null>(null);
  const [bw, setBw] = useState(() => localStorage.getItem('photostudio.coupleBw') === '1');
  const [last, setLast] = useState<CoupleLookResult | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  useEffect(() => onCoupleBusy(setBusy), []);
  useEffect(() => { setLast(null); setHint(null); }, [photoId]);

  const run = async (id: CoupleLookId | 'auto') => {
    const r = await applyCoupleLook(id, { bwVersion: bw });
    if (r) setLast(r);
  };
  const suggest = () => {
    const c = recommendCoupleLook();
    if (!c) return;
    const l = COUPLE_LOOKS[c.look];
    setHint(`Suggested: ${l.letter} · ${l.name}, for ${c.reasons.join(', ')}.${c.suggestBw ? ` A B&W version may also suit it (${c.bwReason}).` : ''}`);
  };

  const lookBtn = (id: CoupleLookId, icon: React.ReactNode) => {
    const l = COUPLE_LOOKS[id];
    return (
      <button key={id} className={`btn sm block couple-look${last?.look === id ? ' active' : ''}`} disabled={!!busy || photoId == null}
        title={`${l.inspiredBy ? `Inspired by ${l.inspiredBy}. ` : ''}Use for: ${l.useFor}.`}
        onClick={() => (id === 'bw' ? makeBwVersion() : run(id))} data-testid={`couple-${id}`}>
        {icon}<span className="grow" style={{ textAlign: 'left' }}>{l.letter} · {id === 'bw' ? 'Add B&W version' : l.name}</span>
      </button>
    );
  };

  return (
    <Section id="dev.couple" title={<>Couple Looks <span className="tag local">On-device</span></>} defaultOpen>
      <p className="dim small mb8">Reference looks for couple photos. Each adds a calmer background and soft face light, and keeps skin tones true. Treat every value as a starting point.</p>
      <div className="col" style={{ gap: 6 }}>
        <button className="btn sm primary block" disabled={!!busy || photoId == null} onClick={() => run('auto')} data-testid="couple-auto"><Sparkles size={12} />Auto: pick the look for this photo</button>
        {lookBtn('cinematic', <Clapperboard size={12} />)}
        {lookBtn('soft-film', <Film size={12} />)}
        {lookBtn('bw', <Contrast size={12} />)}
      </div>
      <label className="check mt8"><input type="checkbox" checked={bw} onChange={e => { setBw(e.target.checked); localStorage.setItem('photostudio.coupleBw', e.target.checked ? '1' : '0'); }} />Also make a B&W version</label>
      <div className="row mt8">
        <button className="btn sm ghost" disabled={!!busy || photoId == null} onClick={suggest}><Heart size={12} />Which look suits this photo?</button>
      </div>
      {busy && <div className="row small muted mt8"><div className="spinner" />{busy}</div>}
      {hint && !busy && <p className="small mt8">{hint}</p>}
      {last && !busy && (
        <p className="dim small mt8" data-testid="couple-result">
          {COUPLE_LOOKS[last.look].letter} · {COUPLE_LOOKS[last.look].name}: exposure {last.exposure >= 0 ? '+' : ''}{last.exposure.toFixed(2)}
          {last.faceExposure != null && <>, faces +{last.faceExposure.toFixed(2)} EV</>}
          {last.backgroundExposure != null && <>, background {last.backgroundExposure.toFixed(2)} EV</>}
          {last.bwCopyId != null && <>, B&W copy added</>}.
        </p>
      )}
    </Section>
  );
}
