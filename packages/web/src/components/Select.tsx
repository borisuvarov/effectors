// A list to choose one item from, drawn in the site's own style instead of the
// browser's. It follows the select-only combobox of the WAI-ARIA Authoring
// Practices: focus stays on the field, the arrow keys move through the list,
// Enter or Space chooses, Escape closes, and typing jumps to an item.

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';

export type SelectItem<T> = { value: T; label: string };

type Props<T> = {
  label: string;
  items: readonly SelectItem<T>[];
  value: T;
  onChange: (value: T) => void;
  testId?: string;
};

// Letters typed within this many milliseconds of each other make one word to look for.
const TYPING_PAUSE = 600;

export function Select<T>({ label, items, value, onChange, testId }: Props<T>) {
  const id = useId();
  const field = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const typed = useRef({ text: '', at: 0 });
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const chosen = Math.max(0, items.findIndex((item) => Object.is(item.value, value)));
  const last = items.length - 1;

  const show = (index: number) => {
    setActive(index);
    setOpen(true);
  };
  const choose = (index: number) => {
    setOpen(false);
    const item = items[index];
    if (item !== undefined && !Object.is(item.value, value)) onChange(item.value);
  };

  // A press anywhere else closes the list.
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [open]);

  // The active item stays in sight when the list is taller than its box.
  useEffect(() => {
    if (open) list.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [open, active]);

  // The item whose label starts with what was typed. A letter typed alone, or
  // the same letter again and again, goes to the next item with that letter.
  const find = (key: string, from: number): number | null => {
    const now = Date.now();
    const text = (now - typed.current.at < TYPING_PAUSE ? typed.current.text : '') + key.toLowerCase();
    typed.current = { text, at: now };
    const repeated = [...text].every((letter) => letter === text[0]);
    const word = repeated ? text[0]! : text;
    const order = items.map((_, step) => (from + step + (repeated ? 1 : 0)) % items.length);
    const found = order.find((index) => items[index]!.label.toLowerCase().startsWith(word));
    return found ?? null;
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const typing = Date.now() - typed.current.at < TYPING_PAUSE;
    const letter = event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (letter && !(event.key === ' ' && !typing)) {
      event.preventDefault();
      const found = find(event.key, open ? active : chosen);
      if (found !== null) show(found);
      else if (!open) show(chosen);
      return;
    }
    if (open && event.key === 'Tab') {
      // The choice is kept and focus moves on, as from the browser's own list.
      choose(active);
      return;
    }
    const keys: Record<string, () => void> = open
      ? {
          ArrowDown: () => (event.altKey ? choose(active) : setActive(Math.min(active + 1, last))),
          ArrowUp: () => (event.altKey ? choose(active) : setActive(Math.max(active - 1, 0))),
          PageDown: () => setActive(Math.min(active + 10, last)),
          PageUp: () => setActive(Math.max(active - 10, 0)),
          Home: () => setActive(0),
          End: () => setActive(last),
          Enter: () => choose(active),
          ' ': () => choose(active),
          Escape: () => setOpen(false),
        }
      : {
          ArrowDown: () => show(chosen),
          ArrowUp: () => show(chosen),
          Home: () => show(0),
          End: () => show(last),
          Enter: () => show(chosen),
          ' ': () => show(chosen),
        };
    const act = keys[event.key];
    if (act === undefined) return;
    event.preventDefault();
    act();
  };

  return (
    <div className="field">
      <span className="field-label" id={`${id}-label`} onClick={() => field.current?.focus()}>
        {label}
      </span>
      <div className="select" ref={box}>
        <div
          ref={field}
          className="select-field"
          role="combobox"
          tabIndex={0}
          aria-labelledby={`${id}-label`}
          aria-haspopup="listbox"
          aria-controls={`${id}-list`}
          aria-expanded={open}
          aria-activedescendant={open ? `${id}-${active}` : undefined}
          onClick={() => (open ? setOpen(false) : show(chosen))}
          onKeyDown={onKeyDown}
          onBlur={() => setOpen(false)}
          data-testid={testId}
        >
          {/* Every label is laid out in one cell, so the field is as wide as the longest and does not jump. */}
          <span className="select-value">
            {items.map((item, index) => (
              <span key={index} data-shown={index === chosen || undefined}>
                {item.label}
              </span>
            ))}
          </span>
          <svg className="select-mark" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2 4.5 6 8.5 10 4.5" />
          </svg>
        </div>
        <ul
          ref={list}
          className="select-list"
          id={`${id}-list`}
          role="listbox"
          aria-labelledby={`${id}-label`}
          tabIndex={-1}
          hidden={!open}
          // Focus stays on the field, so the field does not close the list before a click lands.
          onMouseDown={(event) => event.preventDefault()}
        >
          {items.map((item, index) => (
            <li
              key={index}
              id={`${id}-${index}`}
              role="option"
              aria-selected={index === chosen}
              data-chosen={index === chosen || undefined}
              data-active={(open && index === active) || undefined}
              onPointerMove={() => index !== active && setActive(index)}
              onClick={() => choose(index)}
            >
              <span className="select-item">{item.label}</span>
              <svg className="select-tick" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M2 6.5 5 9.5 10 3" />
              </svg>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
