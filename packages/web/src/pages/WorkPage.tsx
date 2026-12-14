// The tasks this browser's key has taken, and the key itself.

import { useState } from 'react';
import { escrowActions, formatUsdc, type ExecutorSlots, type TaskView } from '@effectors/protocol';
import { Hex, Moment, Usdc } from '../components/Bits';
import { count, networkTitle, shorten } from '../lib/format';
import { useLoad, useNow } from '../lib/hooks';
import { backupText, isBackedUp, markBackedUp, readBackup, restoreIdentity } from '../lib/identity';
import { saveBytes } from '../lib/files';
import { links } from '../lib/router';
import { server } from '../lib/server';
import { untilText } from '../lib/time';
import { waitFor } from '../lib/wait';
import { STAGE_ORDER, stageOf, type Stage } from '../lib/work';
import { useSession } from '../session';

const STAGE_TITLE: Record<Stage, string> = {
  'to-collect': 'Ready to collect',
  'to-do': 'To do',
  'in-review': 'In review',
  paid: 'Paid',
  rejected: 'Rejected',
  missed: 'Not handed in',
  'can-take': '',
  'needs-record': '',
  'not-open': '',
};

function KeySection({ holds }: { /** How many tasks the key has taken; null while that is not known. */ holds: number | null }) {
  const { identity } = useSession();
  const [shown, setShown] = useState(false);
  const [backedUp, setBackedUp] = useState(() => isBackedUp(identity));
  const [restoring, setRestoring] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const backup = backupText(identity);

  const show = () => {
    setShown(true);
    markBackedUp(identity);
    setBackedUp(true);
  };

  const restore = () => {
    const given = readBackup(restoring);
    if (given === 'not-a-backup') return setProblem('A backup is 72 characters: the digits 0 to 9 and the letters a to f.');
    if (given === 'mistyped') {
      return setProblem('This is not a backup as it was shown: a character is wrong or missing. Check it against your copy.');
    }
    if (given.executorKey === identity.executorKey) return setProblem('That is the key this browser already has.');
    // Replacing the key cannot be undone, and the key above may be the only way to a payment.
    if (!backedUp && holds !== 0) {
      return setProblem(
        holds === null
          ? 'Your tasks have not loaded, so this page cannot tell whether the key above holds work. Show its backup and keep it first.'
          : `The key above holds ${count(holds, 'task')} and has no backup. Show its backup and keep it first: without it that work is lost.`,
      );
    }
    restoreIdentity(restoring);
    window.location.reload();
  };

  return (
    <section className="key">
      <h2>Your key</h2>
      <p>
        On this market you are a key, not an account. It was made in this browser and exists only here. Whoever has it can
        hand in results and collect payments for the tasks taken with it, and without it nobody can, you included.
      </p>
      <dl className="facts wide">
        <dt>Known to the market as</dt>
        <dd className="hex wrap" data-testid="executor-key">
          {identity.executorKey}
        </dd>
      </dl>
      {!backedUp && (
        <p className="warn" data-testid="backup-warning">
          You have no backup yet. Clearing this browser's data would lose the key.
        </p>
      )}
      {shown ? (
        <div className="backup">
          <p>Keep this text somewhere safe and private:</p>
          <p className="hex wrap secret" data-testid="backup">
            {backup}
          </p>
          <div className="buttons">
            <button type="button" className="plain" onClick={() => void navigator.clipboard.writeText(backup)}>
              Copy
            </button>
            <button type="button" className="plain" onClick={() => saveBytes('effectors-key.txt', new TextEncoder().encode(`${backup}\n`))}>
              Save as a file
            </button>
            <button type="button" className="plain" onClick={() => setShown(false)}>
              Hide
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="plain" onClick={show} data-testid="show-backup">
          Show the backup
        </button>
      )}

      <details className="settings">
        <summary>Use a key from a backup</summary>
        <p>
          This replaces the key above in this browser. If that key holds any work, back it up first: it cannot be brought
          back afterwards.
        </p>
        <label>
          The backup text
          <input
            value={restoring}
            onChange={(event) => {
              setRestoring(event.target.value);
              setProblem(null);
            }}
            autoComplete="off"
            spellCheck={false}
            data-testid="restore-input"
          />
        </label>
        {problem && <p className="bad">{problem}</p>}
        <button type="button" className="plain" onClick={restore} disabled={restoring.trim() === ''} data-testid="restore">
          Replace this browser's key
        </button>
      </details>
    </section>
  );
}

function PayoutSection() {
  const { info, payoutAddress, setPayoutAddress } = useSession();
  const [text, setText] = useState(payoutAddress ?? '');
  const [state, setState] = useState<'idle' | 'saved' | { wrong: string }>('idle');
  return (
    <section className="key">
      <h2>Where payments go</h2>
      <p>
        Rewards are paid in USDC{info ? ` on ${networkTitle(info.network)}` : ''}. The site asks for an address when you hand
        in a result, and once review is over the server sends the reward there by itself. The address below is the one
        this browser offers next time; a reward already arranged goes where it was arranged to, and its task's page can
        send it elsewhere. It can be a wallet of your own or a deposit address an exchange gives you for USDC on Base.
        Everyone can see which address a payment went to, so an address you also use elsewhere ties your work here to
        that.
      </p>
      <form
        className="payout"
        onSubmit={(event) => {
          event.preventDefault();
          const wrong = setPayoutAddress(text);
          setState(wrong === null ? 'saved' : { wrong });
        }}
      >
        <label>
          Payout address
          <input
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setState('idle');
            }}
            placeholder="0x…"
            spellCheck={false}
            autoComplete="off"
            data-testid="payout-setting"
          />
        </label>
        {typeof state === 'object' && <p className="bad">{state.wrong}</p>}
        {state === 'saved' && <p className="quiet">Remembered.</p>}
        <div>
          <button type="submit" className="plain" data-testid="payout-save">
            Remember this address
          </button>
        </div>
      </form>
    </section>
  );
}

export function WorkPage() {
  const session = useSession();
  const { identity, payoutAddress } = session;
  const now = useNow();
  const me = identity.executorKey;
  const loaded = useLoad(() => server.slots(me), me, 10_000);
  const busy = session.activity !== null;

  const collect = (task: TaskView, recipient: string) => {
    void session.run(
      'Collecting the payment',
      async (report) => {
        await session.act((signer, market) => escrowActions.collectPayout(signer, market, task.id, recipient), report);
        report('waiting for the server to see it');
        const paid = (seen: ExecutorSlots) => seen.slots.some((held) => held.task.id === task.id && held.slot.status === 'paid');
        loaded.set(await waitFor(() => server.slots(me), paid));
      },
      `Payment collected: ${formatUsdc(BigInt(task.reward))} USDC`,
    );
  };

  const held = (loaded.data?.slots ?? []).map((item) => ({ ...item, stage: stageOf(item.task, item.slot, now) }));
  const earned = held.filter((item) => item.stage === 'paid').reduce((sum, item) => sum + BigInt(item.task.reward), 0n);
  const paidCount = held.filter((item) => item.stage === 'paid').length;

  const detail = (task: TaskView, stage: Stage, arranged: boolean) => {
    switch (stage) {
      case 'to-do':
        return (
          <>
            hand in by <Moment at={task.submitDeadline} /> ({untilText(task.submitDeadline, now)})
          </>
        );
      case 'in-review':
        return (
          <>
            the customer can reject it until <Moment at={task.reviewDeadline} />
            {arranged ? ', then the server sends the reward' : ''}
          </>
        );
      case 'to-collect':
        // The server sends it; the task's own page can still collect it by hand.
        if (arranged) return 'the server is sending the reward';
        // Without an address to pay to, the task's own page asks for one.
        return payoutAddress === null ? (
          <a href={links.task(task.id)} data-testid="collect-on-page">
            Collect <Usdc units={task.reward} />
          </a>
        ) : (
          <button type="button" className="primary" onClick={() => collect(task, payoutAddress)} disabled={busy} data-testid="collect">
            Collect <Usdc units={task.reward} /> to <Hex value={payoutAddress} head={6} tail={4} />
          </button>
        );
      case 'paid':
        return <Usdc units={task.reward} />;
      case 'rejected':
        return 'the reason is on the task page';
      default:
        return 'the deadline passed';
    }
  };

  return (
    <div className="reading">
      <h1>My work</h1>
      {loaded.error && <p className="bad">Your tasks could not be loaded. {loaded.error}</p>}
      {loaded.data === undefined && !loaded.error && <p className="quiet">Loading your tasks</p>}
      {loaded.data !== undefined && held.length === 0 && (
        <p className="empty" data-testid="no-work">
          You have not taken a task with this browser's key yet. <a href={links.tasks}>See what is open.</a>
        </p>
      )}
      {paidCount > 0 && (
        <p className="intro" data-testid="earned">
          Paid so far: <Usdc units={earned} /> for {count(paidCount, 'result')}
          {loaded.data?.more ? ', among the tasks shown here' : ''}. Paid results are this key's record: some tasks are open
          only to keys that have enough of them.
        </p>
      )}
      {loaded.data?.more && (
        <p className="warn" data-testid="more-work">
          This key has taken more tasks than one page shows: these are the {loaded.data.slots.length} most recent. An older
          task opens by its address, and its payment can be collected on its own page.
        </p>
      )}

      {STAGE_ORDER.map((stage) => {
        const items = held.filter((item) => item.stage === stage);
        if (items.length === 0) return null;
        return (
          <section key={stage} data-testid={`work-${stage}`}>
            <h2>{STAGE_TITLE[stage]}</h2>
            <ul className="work">
              {items.map(({ task, payoutArranged }) => (
                <li key={task.id} data-testid="work-item" data-task-id={task.id}>
                  <a href={links.task(task.id)}>{task.title ?? `Task ${shorten(task.id)}`}</a>
                  <span className="work-detail">{detail(task, stage, payoutArranged)}</span>
                </li>
              ))}
            </ul>
          </section>
        );
      })}

      <PayoutSection />
      <KeySection holds={loaded.data ? loaded.data.slots.length : null} />
    </div>
  );
}
