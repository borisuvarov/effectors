// A task's deadlines as a scale with a pointer at the present.

import type { CSSProperties } from 'react';
import type { TaskView } from '@effectors/protocol';
import { nowInWords, scaleOf } from '../lib/scale';
import { formatSpan } from '../lib/time';
import { Moment } from './Bits';

const edge = (index: number, last: number): string => (index === 0 ? 'first' : index === last ? 'last' : 'middle');

export function DeadlineScale({ task, now }: { task: TaskView; now: number }) {
  const scale = scaleOf(task, now);
  const count = scale.stretches.length;
  const marks = [{ label: 'Listed', at: scale.start }, ...scale.stretches.map((stretch) => ({ label: stretch.endLabel, at: stretch.to }))];

  return (
    <div className="scale" data-testid="scale">
      <div className="scale-track" style={{ '--stretches': count } as CSSProperties}>
        {scale.stretches.map((stretch, index) => (
          <div
            key={stretch.endLabel}
            className={`scale-stretch ${scale.current === null || index < scale.current ? 'past' : index === scale.current ? 'current' : 'ahead'}`}
          >
            {stretch.name}
          </div>
        ))}
        {scale.pointer !== null && (
          <div className="scale-pointer" style={{ left: `${(scale.pointer * 100).toFixed(2)}%` }} aria-hidden="true" />
        )}
      </div>
      <ol className="scale-marks">
        {marks.map((mark, index) => (
          <li key={mark.label} className={edge(index, count)} style={{ left: `${(index / count) * 100}%` }}>
            <span>{mark.label}</span>
            <Moment at={mark.at} />
          </li>
        ))}
      </ol>
      <p className="scale-now">{nowInWords(task, now, formatSpan)}</p>
    </div>
  );
}
