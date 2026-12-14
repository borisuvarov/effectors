// Loading something from the server and keeping it fresh, and the present
// moment for pages that count down to deadlines.

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { errorMessage } from './format';

export type Loaded<T> = {
  /** Undefined until the first answer. */
  data: T | undefined;
  error: string | null;
  reload: () => Promise<void>;
  /** Puts in data the caller already has, for example from a wait of its own. */
  set: (data: T) => void;
};

/**
 * Calls `load` now, again every `everyMs` (0 for once) and whenever `key`
 * changes. Old data stays on screen while newer data is on its way, and an
 * answer that arrives after a newer request was made is dropped.
 */
export function useLoad<T>(load: () => Promise<T>, key: string, everyMs: number): Loaded<T> {
  const [state, setState] = useState<{ key: string; data: T | undefined; error: string | null }>({
    key,
    data: undefined,
    error: null,
  });
  const latest = useRef(0);
  const loader = useRef(load);
  loader.current = load;
  const shown = useRef(key);
  shown.current = key;

  const reload = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const data = await loader.current();
      if (mine === latest.current) setState({ key, data, error: null });
    } catch (error) {
      if (mine === latest.current) setState((old) => ({ key, data: old.key === key ? old.data : undefined, error: errorMessage(error) }));
    }
  }, [key]);

  useEffect(() => {
    void reload();
    if (everyMs <= 0) return;
    const timer = window.setInterval(() => void reload(), everyMs);
    return () => window.clearInterval(timer);
  }, [reload, everyMs]);

  const set = useCallback(
    (data: T) => {
      // An answer for a key the page has since moved away from is not this page's data.
      if (shown.current !== key) return;
      latest.current += 1;
      setState({ key, data, error: null });
    },
    [key],
  );

  // What was loaded for another key is not this key's data.
  const current = state.key === key ? state : { data: undefined, error: null };
  return { data: current.data, error: current.error, reload, set };
}

const NowContext = createContext(0);

export const NowProvider = NowContext.Provider;

/**
 * Seconds since the Unix epoch, updated every second. It follows the server's
 * clock where this computer's is visibly off: deadlines are judged by the
 * chain, and a server keeps closer to it than a laptop set by hand.
 */
export const useNow = (): number => useContext(NowContext);

/** `ahead` is how many seconds to add to this computer's clock. */
export function useTicking(ahead = 0): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return now + ahead;
}

/** Differences smaller than this are the time an answer takes to arrive, not a wrong clock. */
const CLOCK_TOLERANCE = 10;

/**
 * How many seconds the server's clock is ahead of this computer's, from an
 * answer that said `serverTime` and was asked for at `askedAt` and received
 * at `receivedAt` (both in milliseconds, by this computer). Zero when the two
 * clocks agree closely enough.
 */
export function clockAhead(serverTime: number, askedAt: number, receivedAt: number): number {
  const ahead = Math.round(serverTime - (askedAt + receivedAt) / 2000);
  return Math.abs(ahead) < CLOCK_TOLERANCE ? 0 : ahead;
}
