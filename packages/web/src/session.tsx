// What the whole site shares: the server it was loaded from, this browser's
// key, where payments go, and the one piece of work in progress.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { normalAddress, readAddress, type MarketInfo, type ServerInfo, type Signer } from '@effectors/protocol';
import { errorMessage } from './lib/format';
import { clockAhead } from './lib/hooks';
import { loadIdentity, watchIdentity, type Identity } from './lib/identity';
import { server } from './lib/server';
import { within } from './lib/wait';

export type Notice = { id: number; kind: 'ok' | 'error'; text: string };

export type Report = (step: string) => void;

/** Signs one escrow action and returns the call that carries the signature. */
export type Action = (signer: Signer, market: MarketInfo) => Promise<string>;

export type Session = {
  info: ServerInfo | null;
  /** Why the server's settings could not be read. */
  infoError: string | null;
  /** Seconds the server's clock is ahead of this computer's; zero when they agree closely. */
  clockAhead: number;
  identity: Identity;
  /** The address payments for results go to, as last given; null until one is. */
  payoutAddress: string | null;
  /** Remembers a payout address. Returns why not when the text is not one, null when it was taken. */
  setPayoutAddress: (text: string) => string | null;
  /** What is being done right now, in words; null when nothing is. */
  activity: string | null;
  notices: Notice[];
  /** Shows the person a notice: good news goes away by itself, a failure stays until it is read. */
  notify: (kind: Notice['kind'], text: string) => void;
  dismiss: (id: number) => void;
  /**
   * Does one piece of work; nothing else starts until it ends. `report` says
   * what is going on. Returns what the work returned, or null when it failed
   * or something else was in progress. A failure is shown to the person.
   */
  run: <T>(label: string, work: (report: Report) => Promise<T>, done?: string) => Promise<T | null>;
  /**
   * One escrow action, for use inside `run`: signed in this page with this
   * browser's key, then sent by the server, which pays the fee. Resolves with
   * the transaction once the chain has applied it.
   */
  act: (action: Action, report: Report) => Promise<string>;
};

const PAYOUT_KEY = 'effectors:payout-address';

const SessionContext = createContext<Session | null>(null);

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error('No session: the page is rendered outside SessionProvider');
  return session;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const identity = useMemo(loadIdentity, []);
  // Another tab replaced the key: this one starts over with it, rather than go on with a key stored nowhere.
  useEffect(() => watchIdentity(() => window.location.reload()), []);
  const [info, setInfo] = useState<ServerInfo | null>(null);
  const [infoError, setInfoError] = useState<string | null>(null);
  const [ahead, setClockAhead] = useState(0);
  const [payoutAddress, setPayout] = useState<string | null>(() => normalAddress(localStorage.getItem(PAYOUT_KEY) ?? ''));
  const [activity, setActivity] = useState<string | null>(null);
  const [notices, setNotices] = useState<Notice[]>([]);
  const busy = useRef(false);
  const nextNotice = useRef(0);
  // The page can show a task, and a button for it, before the server has said
  // which market it serves: an action pressed in that moment waits for it.
  const firstInfo = useRef<{ promise: Promise<ServerInfo>; resolve: (found: ServerInfo) => void } | null>(null);
  if (firstInfo.current === null) {
    let resolve: (found: ServerInfo) => void = () => {};
    const promise = new Promise<ServerInfo>((done) => (resolve = done));
    firstInfo.current = { promise, resolve };
  }

  useEffect(() => {
    let stopped = false;
    const read = () => {
      const askedAt = Date.now();
      return server.info().then(
        (found) => {
          if (stopped) return;
          firstInfo.current!.resolve(found);
          setInfo(found);
          setClockAhead(clockAhead(found.time, askedAt, Date.now()));
          setInfoError(null);
        },
        (error: unknown) => {
          if (stopped) return;
          setInfoError(errorMessage(error));
          // A server that is starting up answers a little later.
          window.setTimeout(read, 5000);
        },
      );
    };
    void read();
    return () => {
      stopped = true;
    };
  }, []);

  const dismiss = useCallback((id: number) => setNotices((all) => all.filter((notice) => notice.id !== id)), []);

  const notify = useCallback(
    (kind: Notice['kind'], text: string) => {
      const id = nextNotice.current++;
      setNotices((all) => [...all, { id, kind, text }].slice(-4));
      // Good news goes away by itself; a failure stays until it is read.
      if (kind === 'ok') window.setTimeout(() => dismiss(id), 12_000);
    },
    [dismiss],
  );

  const run = useCallback<Session['run']>(
    async (label, work, done) => {
      if (busy.current) return null;
      busy.current = true;
      setActivity(label);
      try {
        const result = await work((step) => setActivity(`${label}: ${step}`));
        if (done) notify('ok', done);
        return result;
      } catch (error) {
        notify('error', `${label} did not work. ${errorMessage(error)}`);
        return null;
      } finally {
        busy.current = false;
        setActivity(null);
      }
    },
    [notify],
  );

  const setPayoutAddress = useCallback((text: string): string | null => {
    const read = readAddress(text);
    if ('problem' in read) {
      return read.problem === 'checksum'
        ? 'This address has a typing mistake: its capital letters do not match the check they carry. Copy it again from where it came from.'
        : 'That is not an address. An address is 0x followed by 40 characters, digits and the letters a to f.';
    }
    if (info !== null && read.address.toLowerCase() === info.market.escrow.toLowerCase()) {
      return "That is the market's escrow, which holds the rewards: USDC sent to it would belong to nobody, so the contract does not pay there. Name an address of your own.";
    }
    try {
      localStorage.setItem(PAYOUT_KEY, read.address);
    } catch {
      // Not remembered, still in effect.
    }
    setPayout(read.address);
    return null;
  }, [info]);

  const act = useCallback<Session['act']>(
    async (action, report) => {
      let known = info;
      if (known === null) {
        report('waiting for the server to say which market it serves');
        known = await within(
          30,
          'The server has not said which market it serves yet. Try again in a minute.',
          firstInfo.current!.promise,
        );
      }
      report('signing it with your key');
      const data = await action(identity.signer, known.market);
      report('sending it');
      return within(
        300,
        'The server took the call, but the chain has not confirmed it in five minutes. It may still go through: look at the task again in a while before repeating anything.',
        server.relay(data),
      );
    },
    [info, identity],
  );

  const session: Session = {
    info,
    infoError,
    clockAhead: ahead,
    identity,
    payoutAddress,
    setPayoutAddress,
    activity,
    notices,
    notify,
    dismiss,
    run,
    act,
  };
  return <SessionContext.Provider value={session}>{children}</SessionContext.Provider>;
}
