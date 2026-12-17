import { useId } from 'react';
import type { Equipment } from '../../api.js';
import { FIGURE_BODY, FIGURE_LABEL, type FigureKey } from './figures.js';

// LEAD redesign (owner, 17 Dec 2026): the item's figure, picked from its name and master-data type.
const RULES: [RegExp, FigureKey][] = [
  [/autoclave|sterili[sz]er|\bSIP\b/i, 'steriliser'],
  [/\bAHU\b|HVAC|air handling|\bair\b/i, 'ahu'],
  [/press|compression/i, 'tablet-press'],
  [/blend|mixer|granulat|\bRMG\b|bin\b/i, 'blender'],
  [/dryer|drier|\bFB[DE]\b|fluid bed/i, 'fluid-bed-dryer'],
  [/balance|weigh|scale\b/i, 'balance'],
  [/\bpH\b|conductivity|meter\b/i, 'ph-meter'],
];

export function figureFor(e: Pick<Equipment, 'kind' | 'name' | 'type' | 'code'>): FigureKey {
  if (e.kind === 'area') return 'room'; // areas and rooms
  const text = `${e.name} ${e.type ?? ''} ${e.code}`;
  for (const [re, key] of RULES) if (re.test(text)) return key;
  return e.kind === 'instrument' ? 'balance' : 'machine';
}

/** One figure. Its gradient ids get a per-instance prefix (useId), so many figures can share a page. */
export function Figure({ figure, label, className, idle }: { figure: FigureKey; label?: string; className?: string; idle?: boolean }) {
  const prefix = `fig${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <svg viewBox="0 0 240 200" role="img" aria-label={label ?? FIGURE_LABEL[figure]}
      className={`fig fig-${figure}${idle ? ' idle' : ''}${className ? ` ${className}` : ''}`}
      // The bodies are the app's own static drawings (figures.ts), never user data.
      dangerouslySetInnerHTML={{ __html: FIGURE_BODY[figure].replaceAll('@@', prefix) }} />
  );
}

export function ItemFigure({ equipment, className, idle }: { equipment: Pick<Equipment, 'kind' | 'name' | 'type' | 'code'>; className?: string; idle?: boolean }) {
  return <Figure figure={figureFor(equipment)} label={`Figure: ${FIGURE_LABEL[figureFor(equipment)]}`} className={className} idle={idle} />;
}
