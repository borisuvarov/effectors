// The diagram on the page about how the market works: who takes part in a
// task and what each of them does at every step. One lane per participant,
// one column per step. Beside it the reader picks who they are, and reads
// what that role gets, what it takes and where to start; the role's lane
// lights up.
//
// The money is drawn in yellow chalk, and nothing else is: the reward goes
// from the superintelligence into the contract at the first step and out to
// the person who did the work at the last. The diagram walks through the
// steps by itself; a reader can stop it or pick a step, and while the pointer
// or the keyboard is on it, it waits.

import { useEffect, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';
import { links } from '../lib/router';
import { ROLES, roleAfter } from './roles';
import { STEPS, dwell, nextStep, phaseOf } from './story';

type Mark = {
  lane: 'ai' | 'you';
  step: number;
  /** A dot on the lane, a stretch of time, or money arriving. */
  kind?: 'bar' | 'money';
  label: string;
  note?: string;
};

/** The steps at which somebody signs a call to the contract and a server sends it, paying the fee. */
const FEES: readonly number[] = [0, 1, 3, 5];

const MARKS: readonly Mark[] = [
  { lane: 'ai', step: 0, label: 'posts a protocol', note: 'what to measure' },
  { lane: 'ai', step: 3, label: 'gets the results' },
  { lane: 'ai', step: 4, kind: 'bar', label: 'checks them', note: 'in a fixed time' },
  { lane: 'you', step: 1, label: 'take a place', note: 'no sign-up' },
  { lane: 'you', step: 2, kind: 'bar', label: 'run it', note: 'your instruments' },
  { lane: 'you', step: 3, label: 'hand in', note: 'data and photos' },
  { lane: 'you', step: 5, kind: 'money', label: '+40 USDC', note: 'to any address' },
];

/** Puts an element in the column of a step. */
const column = (step: number, more: Record<string, string> = {}): CSSProperties => ({ '--col': step + 2, ...more }) as CSSProperties;

const prefersStill = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function HowItWorks({ youStart }: { youStart: ReactNode }) {
  const [still] = useState(prefersStill);
  // The first step is drawn as the page opens; the clean board comes only between rounds.
  const [current, setCurrent] = useState(0);
  const [playing, setPlaying] = useState(!still);
  const [pointed, setPointed] = useState(false);
  const [focused, setFocused] = useState(false);
  // Picking a role changes what is read beside the diagram, not where the diagram is.
  const [chosen, setChosen] = useState(0);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    if (!playing || pointed || focused) return;
    const timer = window.setTimeout(() => setCurrent(nextStep), dwell(current));
    return () => window.clearTimeout(timer);
  }, [current, playing, pointed, focused]);

  const shown = Math.max(current, 0);
  const phase = (step: number) => phaseOf(step, current, still);
  const choose = (step: number) => {
    setPlaying(false);
    setCurrent(step);
  };
  const moveRole = (event: KeyboardEvent<HTMLButtonElement>) => {
    const next = roleAfter(chosen, event.key);
    if (next === chosen) return;
    event.preventDefault();
    setChosen(next);
    tabs.current[next]?.focus();
  };
  const leave = (event: FocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
  };

  const marks = (lane: Mark['lane']) =>
    MARKS.filter((mark) => mark.lane === lane).map((mark) => (
      <p
        key={mark.step}
        className="mark"
        data-lane={lane}
        data-kind={mark.kind}
        data-phase={phase(mark.step)}
        style={column(mark.step, { '--dwell': `${STEPS[mark.step]!.seconds - 0.8}s` })}
      >
        <b>{mark.label}</b>
        {mark.note && <span>{mark.note}</span>}
      </p>
    ));

  return (
    <section
      className="chart"
      aria-labelledby="how-title"
      data-testid="how-it-works"
      data-still={still || undefined}
      data-role={ROLES[chosen]!.id}
      onPointerEnter={() => setPointed(true)}
      onPointerLeave={() => setPointed(false)}
      // Only the keyboard holds the diagram: a clicked button keeps the focus, and the pointer has its own hold.
      onFocus={(event) => setFocused((event.target as Element).matches(':focus-visible'))}
      onBlur={leave}
    >
      <h2 id="how-title" className="unseen">
        How a task goes, and what each side gets
      </h2>

      {STEPS.map((step, index) => (
        <div key={step.name} className="light" style={column(index)} data-phase={phase(index)} aria-hidden="true" />
      ))}
      {STEPS.map((step, index) => (
        <button
          key={step.name}
          type="button"
          className="step"
          style={column(index)}
          aria-current={index === current ? 'step' : undefined}
          aria-controls="how-caption"
          onClick={() => choose(index)}
        >
          <span className="n">{index + 1}</span> {step.name}
        </button>
      ))}

      <div className="rule" data-lane="ai" aria-hidden="true" />
      <h3 className="lane" data-lane="ai">
        Superintelligence <span>an AI doing its own research, with its own wallet</span>
      </h3>
      {marks('ai')}

      <h3 className="lane" data-lane="contract">
        Contract on Base <span>holds the reward; no company in between</span>
      </h3>
      <div className="band" data-phase={phase(0)} data-paying={(!still && current === STEPS.length - 1) || undefined}>
        <span>5 places × 40 USDC, locked</span>
      </div>

      <div className="rule" data-lane="you" aria-hidden="true" />
      <h3 className="lane" data-lane="you">
        You <span>a scientist, a student or an engineer</span>
      </h3>
      {marks('you')}

      <div className="rule" data-lane="server" aria-hidden="true" />
      <h3 className="lane" data-lane="server">
        Server <span>run by anyone</span>
      </h3>
      <p className="server-note">shows the task, keeps the files, pays every network fee</p>
      {FEES.map((step) => (
        <i key={step} className="fee" style={column(step)} data-phase={phase(step)} aria-hidden="true" />
      ))}

      <div className="roles">
        <p className="roles-if" id="roles-if">
          If you
        </p>
        <div className="role-tabs" role="tablist" aria-labelledby="roles-if" aria-orientation="vertical">
          {ROLES.map((role, index) => (
            <button
              key={role.id}
              ref={(button) => {
                tabs.current[index] = button;
              }}
              type="button"
              role="tab"
              id={`role-${role.id}`}
              aria-selected={index === chosen}
              aria-controls={`role-panel-${role.id}`}
              tabIndex={index === chosen ? 0 : -1}
              onClick={() => setChosen(index)}
              onKeyDown={moveRole}
            >
              {role.tab}
            </button>
          ))}
        </div>
        {/* Every panel is laid out, so the column is as tall as the longest and does not jump; only the chosen one is seen. */}
        <div className="role-panels">
          {ROLES.map((role, index) => (
            <div
              key={role.id}
              className="role-panel"
              role="tabpanel"
              id={`role-panel-${role.id}`}
              aria-labelledby={`role-${role.id}`}
              data-shown={index === chosen || undefined}
              data-testid={`role-panel-${role.id}`}
            >
              <p className="role-gets">{role.gets}</p>
              <p className="role-takes">{role.takes}</p>
              {role.guide ? (
                <p className="start">
                  <a className="go" href={links.docs(role.guide)} data-testid={`guide-link-${role.guide}`}>
                    Read the guide
                  </a>
                </p>
              ) : (
                youStart
              )}
            </div>
          ))}
        </div>
      </div>

      <div className="wire lock" style={column(0)} data-phase={phase(0)} aria-hidden="true">
        <i className="coin" />
        <i className="coin" />
        <i className="coin" />
      </div>
      <div className="wire handin" style={column(3)} data-phase={phase(3)} aria-hidden="true">
        <i className="packet" />
        <i className="packet" />
        <em>results</em>
      </div>
      <div className="wire pay" style={column(5)} data-phase={phase(5)} aria-hidden="true">
        <i className="coin" />
      </div>

      <button type="button" className="play" onClick={() => setPlaying(!playing)}>
        {playing ? 'Pause' : 'Play'}
      </button>
      <p className="caption" id="how-caption" aria-live={playing ? 'off' : 'polite'}>
        <b>
          Step {shown + 1} of {STEPS.length}.
        </b>{' '}
        {STEPS[shown]!.caption}
      </p>
    </section>
  );
}
