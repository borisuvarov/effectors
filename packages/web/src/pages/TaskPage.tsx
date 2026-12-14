// One task: the protocol, what the executor can do about it, and the results.

import { useMemo, useRef, useState } from 'react';
import {
  MIN_PHOTOS,
  ServerError,
  categoryByCode,
  encodeDocument,
  escrowActions,
  formatUsdc,
  hashDocument,
  type ProtocolDocument,
  type ResultManifest,
  type SlotView,
  type TaskDetail,
} from '@effectors/protocol';
import { Hex, Moment, Problems, Usdc } from '../components/Bits';
import { DeadlineScale } from '../components/DeadlineScale';
import { ArrangePayout, Payout } from '../components/Payout';
import { ProtocolView } from '../components/ProtocolView';
import { ResultForm } from '../components/ResultForm';
import { ResultView } from '../components/ResultView';
import { pickFile, type PickedFile } from '../lib/files';
import { count, errorMessage, shorten } from '../lib/format';
import { clearDraft, loadHandedIn, reconcile, saveHandedIn, stillToUpload, type HandedIn } from '../lib/handin';
import { useLoad, useNow } from '../lib/hooks';
import { isBackedUp } from '../lib/identity';
import { links } from '../lib/router';
import { server } from '../lib/server';
import { untilText } from '../lib/time';
import { retrying, waitFor } from '../lib/wait';
import { stageOf, type Stage } from '../lib/work';
import { useSession, type Report } from '../session';

/** Sends the server every part of a handed-in result it does not hold yet and that this browser has. */
async function uploadResult(
  record: HandedIn,
  files: Map<string, Blob>,
  report: Report,
  keep: (record: HandedIn) => void,
): Promise<HandedIn> {
  let current = record;
  const send = (hash: string, bytes: Uint8Array | Blob) =>
    retrying(
      () => server.upload(hash, bytes),
      (error, attempt) => {
        if (!(error instanceof ServerError)) return null;
        // The server's copy of the chain can be a block behind the chain: for a
        // moment it does not know yet that the chain points at these bytes.
        if (error.status === 404) return attempt < 5 ? 3000 : null;
        // A server takes only so many uploads a minute; a result with many files has to wait its turn.
        if (error.status === 429 && attempt < 60) {
          report('the server asks to slow down; waiting to send the rest');
          return 5000;
        }
        return null;
      },
    );
  for (const hash of stillToUpload(current)) {
    if (hash === current.hash) {
      report('uploading the result document');
      await send(hash, encodeDocument(current.manifest));
    } else {
      const file = files.get(hash);
      if (!file) continue;
      report(`uploading ${current.manifest.files.find((entry) => entry.sha256 === hash)?.name ?? 'a file'}`);
      await send(hash, file);
    }
    current = { ...current, uploaded: [...current.uploaded, hash] };
    keep(current);
  }
  return current;
}

const SLOT_TEXT: Record<SlotView['status'], string> = {
  claimed: 'working on it',
  submitted: 'handed in',
  rejected: 'rejected by the customer',
  paid: 'paid',
};

function SlotItem({
  slot,
  mine,
  protocol,
  storedFiles,
  submissionOpen,
}: {
  slot: SlotView;
  mine: boolean;
  protocol: ProtocolDocument | null;
  storedFiles: string[];
  submissionOpen: boolean;
}) {
  const { result, rejection } = slot;
  const status = slot.status === 'claimed' && !submissionOpen ? 'handed in nothing' : SLOT_TEXT[slot.status];
  return (
    <li className="slot" data-testid="slot" data-status={slot.status}>
      <h3>
        Executor <Hex value={slot.executor} />
        {mine && <span className="you"> (you)</span>}
        <span className="slot-status">{status}</span>
      </h3>
      {result.state === 'sealed' && <p className="quiet">Hidden from everyone until no more results can be handed in.</p>}
      {result.state === 'hidden' && <p className="quiet">This server does not show this result.</p>}
      {result.state === 'missing' && (
        <p className="quiet">The chain holds the hash of this result, but this server has not received the document.</p>
      )}
      {result.state === 'invalid' && <p className="bad">The document behind this result is not a valid result. {result.problem}</p>}
      {result.state === 'public' && (
        <>
          <ResultView manifest={result.document} protocol={protocol} storedFiles={storedFiles} />
          <Problems title="This result does not match the protocol:" problems={slot.resultProblems} />
        </>
      )}
      {slot.status === 'rejected' && (
        <div className="rejection">
          <h4>Why the customer rejected it</h4>
          {rejection.state === 'public' ? (
            <p className="prose">{rejection.document.reason}</p>
          ) : (
            <p className="quiet">The customer's reason has not reached this server.</p>
          )}
        </div>
      )}
    </li>
  );
}

/** Lets the person give back the files of a result whose upload was cut short. */
function FinishUpload({
  record,
  inMemory,
  busy,
  onFinish,
}: {
  record: HandedIn;
  /** Files this page still holds from the hand-in, by hash. */
  inMemory: Map<string, Blob>;
  busy: boolean;
  onFinish: (files: Map<string, Blob>) => void;
}) {
  const [picked, setPicked] = useState<PickedFile[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const missing = stillToUpload(record);
  const have = new Map<string, Blob>([...inMemory, ...picked.map((file) => [file.sha256, file.file] as const)]);
  const wanted = record.manifest.files.filter((file) => missing.includes(file.sha256));
  const toPick = wanted.filter((file) => !have.has(file.sha256));

  const add = async (input: HTMLInputElement) => {
    const chosen = [...(input.files ?? [])];
    input.value = '';
    try {
      const found = await Promise.all(chosen.map((file) => pickFile(file, null)));
      const strangers = found.filter((file) => !wanted.some((entry) => entry.sha256 === file.sha256));
      setPicked((old) => [...old, ...found.filter((file) => !strangers.includes(file))]);
      setNote(
        strangers.length > 0
          ? `Not part of what you handed in, or changed since: ${strangers.map((file) => file.name).join(', ')}.`
          : null,
      );
    } catch (error) {
      setNote(`A file could not be read. ${errorMessage(error)}`);
    }
  };

  return (
    <div className="unfinished" data-testid="finish-upload">
      <h3>The server does not have all of your result yet</h3>
      <p>
        The chain holds your result's hash, so it counts as handed in. The customer can only read what the server has:
        finish the upload before review starts.
      </p>
      <ul className="prose-list">
        {missing.includes(record.hash) && <li>the result document (this browser has it)</li>}
        {wanted.map((file) => (
          <li key={file.sha256}>
            {file.name} {have.has(file.sha256) ? '(ready to send)' : '(choose it again below)'}
          </li>
        ))}
      </ul>
      {toPick.length > 0 && (
        <label>
          Choose the same files and photos again. They are matched by what is in them, whatever they are called now.
          <input type="file" multiple onChange={(event) => void add(event.target)} data-testid="finish-files" />
        </label>
      )}
      {note && <p className="bad">{note}</p>}
      <button type="button" className="primary" disabled={busy} onClick={() => onFinish(have)} data-testid="finish">
        Finish uploading
      </button>
    </div>
  );
}

function TaskBody({
  detail,
  stale,
  show,
}: {
  detail: TaskDetail;
  /** Why the last attempt to read the task again failed, if it did: what is shown may be out of date. */
  stale: string | null;
  show: (detail: TaskDetail) => void;
}) {
  const session = useSession();
  const { info, identity } = session;
  const now = useNow();
  const { task, protocol } = detail;
  const id = task.id;
  const me = identity.executorKey;

  /** Counts the changes to this browser's records, so that they are read again. */
  const [recordsChanged, setRecordsChanged] = useState(0);
  /** The files of the results handed in from this page, by hash, kept in case an upload has to be finished. */
  const held = useRef(new Map<string, Blob>());

  const customer = useLoad(() => server.standing(task.customer), task.customer, 30_000);
  // What the contract will check a claim against, if the task asks for paid results.
  const myStanding = useLoad(() => server.standing(me), me, 30_000);
  const myPaid = myStanding.data?.asExecutor.paid ?? null;

  const mySlot = detail.slots.find((slot) => slot.executor === me) ?? null;
  const stage: Stage = stageOf(task, mySlot, now, myPaid);
  // What this browser remembers handing in under the hash the chain holds for the slot,
  // put right by what the server shows it has.
  const resultHash = mySlot?.resultHash ?? null;
  const record = useMemo(
    () => (resultHash === null ? null : loadHandedIn(me, id, resultHash)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [me, id, resultHash, recordsChanged],
  );
  const mine =
    record === null || mySlot === null
      ? null
      : reconcile(record, {
          documentMissing: mySlot.result.state === 'missing',
          storedFiles: mySlot.result.state === 'public' ? detail.storedFiles : null,
        });
  const unfinished = mine !== null && stillToUpload(mine).length > 0;
  const arranged = mySlot?.payoutArranged ?? false;
  const busy = session.activity !== null;
  const document = protocol.state === 'public' ? protocol.document : null;
  const reward = formatUsdc(BigInt(task.reward));

  const keep = (next: HandedIn) => {
    saveHandedIn(next);
    setRecordsChanged((count) => count + 1);
  };

  /** Waits until this server's copy of the task shows what a call changed. */
  const settle = async (done: (seen: TaskDetail) => boolean) => {
    const seen = await waitFor(
      () => server.task(id),
      (found) => found !== null && done(found),
    );
    if (seen) show(seen);
  };
  const slotIs = (test: (slot: SlotView) => boolean) => (seen: TaskDetail) =>
    seen.slots.some((slot) => slot.executor === me && test(slot));

  const take = () => {
    void session.run(
      'Taking the task',
      async (report) => {
        await session.act((signer, market) => escrowActions.claimSlot(signer, market, id), report);
        report('waiting for the server to see it');
        await settle(slotIs(() => true));
      },
      'Task taken',
    );
  };

  /** Signs the call that collects the reward at `recipient`, and gives it to the server to send once review is over. */
  const arrange = async (recipient: string) => {
    if (info === null) throw new Error('The server has not said which market it serves yet. Try again in a minute.');
    await server.arrangePayout(await escrowActions.collectPayout(identity.signer, info.market, id, recipient));
  };

  const handIn = (manifest: ResultManifest, files: PickedFile[], recipient: string) => {
    void session.run(
      'Handing in the result',
      async (report) => {
        const hash = await hashDocument(manifest);
        // Added to what is held, not put in its place: an earlier attempt may be the one the chain took.
        for (const file of files) held.current.set(file.sha256, file.file);
        // Saved before the call: once the hash is on chain, this browser has the only copy of the document.
        const saved: HandedIn = { taskId: id, executor: me, hash, manifest, uploaded: [] };
        if (!saveHandedIn(saved)) {
          throw new Error(
            'This browser did not keep a copy of the result: its storage is full or turned off. Nothing was sent. Let this site store data, then hand in again.',
          );
        }
        setRecordsChanged((count) => count + 1);
        await session.act((signer, market) => escrowActions.submitResult(signer, market, id, hash), report);
        // The result is handed in whatever happens to this: the page offers to arrange the payment again.
        report('arranging the payment');
        await arrange(recipient).catch((error: unknown) =>
          session.notify(
            'error',
            `The result is handed in, but the server did not take the instruction to send the reward. ${errorMessage(error)} Arrange it again on this page.`,
          ),
        );
        await uploadResult(saved, held.current, report, keep);
        clearDraft(me, id);
        report('waiting for the server to see it');
        await settle(slotIs((slot) => slot.status !== 'claimed'));
      },
      'Result handed in',
    );
  };

  const finishUpload = (files: Map<string, Blob>) => {
    if (!mine) return;
    void session.run(
      'Uploading the result',
      async (report) => {
        const after = await uploadResult(mine, files, report, keep);
        if (stillToUpload(after).length > 0) throw new Error('Some files are still missing: choose them again.');
        // What the page shows of the server is older than the upload.
        await settle(() => true);
      },
      'The server has all of your result',
    );
  };

  const arrangePayout = (recipient: string) => {
    void session.run(
      'Arranging the payment',
      async (report) => {
        report('signing it with your key');
        await arrange(recipient);
        await settle(slotIs((slot) => slot.payoutArranged));
      },
      'The server will send the reward to that address',
    );
  };

  const collect = (recipient: string) => {
    void session.run(
      'Collecting the payment',
      async (report) => {
        await session.act((signer, market) => escrowActions.collectPayout(signer, market, id, recipient), report);
        report('waiting for the server to see it');
        await settle(slotIs((slot) => slot.status === 'paid'));
      },
      `Payment collected: ${reward} USDC`,
    );
  };

  const action = () => {
    switch (stage) {
      case 'can-take':
        return (
          <>
            <button type="button" className="primary wide" onClick={take} disabled={busy} data-testid="take">
              Take this task
            </button>
            <p className="quiet">
              Taking it keeps one place for you until <Moment at={task.submitDeadline} />. Take it only if you mean to do the
              work: a place left empty is lost to everyone else.
            </p>
            <p className="quiet">
              Photograph the experiment while you do it: the result needs at least {MIN_PHOTOS} photos from different angles.
            </p>
          </>
        );
      case 'needs-record':
        return (
          <p data-testid="needs-record">
            This task is open only to keys with {count(task.minPaid, 'paid result')} or more.{' '}
            {myPaid === null
              ? myStanding.error
                ? 'The record of your key could not be read from the server.'
                : 'Looking up the record of your key.'
              : `Your key has ${myPaid === 0 ? 'none yet' : myPaid}.`}{' '}
            A result counts once its payment is collected. <a href={links.tasks}>Tasks without this condition</a> are open
            to everyone.
          </p>
        );
      case 'not-open':
        return (
          <p>
            {task.phase === 'review' || task.phase === 'settled'
              ? 'This task takes no more results.'
              : task.claimed >= task.slots
                ? 'Every place is taken.'
                : 'The time to take this task has passed.'}
          </p>
        );
      case 'to-do':
        return (
          <>
            <p>
              You took this task. Hand in your result by <Moment at={task.submitDeadline} /> ({untilText(task.submitDeadline, now)}).
            </p>
            <button
              type="button"
              className="plain wide"
              onClick={() => window.document.getElementById('your-result')?.scrollIntoView({ block: 'start' })}
            >
              Go to your result
            </button>
          </>
        );
      case 'missed':
        return <p>You took this task and handed in no result in time.</p>;
      case 'in-review':
        return (
          <>
            <p data-testid="payout-arranged" data-arranged={arranged}>
              Result handed in. The customer can reject it until <Moment at={task.reviewDeadline} />.{' '}
              {arranged
                ? 'After that this server sends the reward to the address you gave, by itself.'
                : 'After that the reward is yours to collect, or this server can send it by itself:'}
            </p>
            {arranged ? (
              <details>
                <summary>Send it to another address</summary>
                <ArrangePayout busy={busy} again onArrange={arrangePayout} />
              </details>
            ) : (
              <ArrangePayout busy={busy} again={false} onArrange={arrangePayout} />
            )}
          </>
        );
      case 'to-collect':
        return arranged ? (
          <>
            <p data-testid="payout-on-its-way">
              Review is over. This server is sending the reward to the address you gave, which takes a few minutes.
            </p>
            <details>
              <summary>Not paid within an hour? Collect it here</summary>
              <Payout units={task.reward} busy={busy} onCollect={collect} />
            </details>
          </>
        ) : (
          <Payout units={task.reward} busy={busy} onCollect={collect} />
        );
      case 'paid':
        return <p>Paid: {reward} USDC.</p>;
      case 'rejected':
        return <p>The customer rejected your result. Their reason is with the result below.</p>;
    }
  };

  const hiddenWhy = (): string => {
    if (task.verdict === 'pending') {
      return 'This server has no protocol document for this task yet. The customer uploads it after posting; it can also arrive from another server of the market.';
    }
    if (task.verdict === 'held') return 'This task is waiting for the operator of this server to look at it.';
    if (task.verdict === 'unlisted') return `This server does not show this task. ${task.verdictReason ?? ''}`;
    if (protocol.state === 'invalid') return `The document behind this task is not a valid protocol. ${protocol.problem}`;
    return 'This server does not have the protocol document of this task.';
  };

  const standing = customer.data?.asCustomer;
  // A flag is only as good as the server behind it, and anyone can be a server:
  // the server keeps only the flags of servers it trusts, and a stranger's text
  // is never put next to the button.
  const trustedFlags = detail.flags.filter((flag) => flag.trusted);

  return (
    <>
    {stale !== null && (
      <p className="warn" data-testid="stale">
        The server does not answer, so this page may be out of date. {stale}
      </p>
    )}
    <div className="task" data-testid="task" data-task-id={id}>
      <header className="task-head">
        <p className="back">
          <a href={links.tasks}>All tasks</a>
        </p>
        <h1>{task.title ?? `Task ${shorten(id)}`}</h1>
        <p className="kind">{categoryByCode(task.category)?.title ?? 'Unknown kind of work'}</p>
        <DeadlineScale task={task} now={now} />
      </header>

      <aside className="deal">
        <p className="deal-reward">
          <Usdc units={task.reward} />
        </p>
        <p className="quiet">for a result the customer does not reject</p>
        <dl className="facts">
          <dt>Repeats wanted</dt>
          <dd>{task.slots}</dd>
          <dt>Taken</dt>
          <dd data-testid="taken">{task.claimed}</dd>
          <dt>Handed in</dt>
          <dd data-testid="handed-in">{task.submitted}</dd>
          {task.minPaid > 0 && (
            <>
              <dt>Open to</dt>
              <dd data-testid="asks-record">keys with {count(task.minPaid, 'paid result')} or more</dd>
            </>
          )}
        </dl>
        {task.slots > 1 && (
          <p className="quiet">
            The customer wants {task.slots} independent results from different people. Each stays hidden until no more can be
            handed in.
          </p>
        )}

        <div className="action" data-testid="stage" data-stage={stage}>
          {action()}
        </div>
        {(stage === 'to-do' || stage === 'in-review' || stage === 'to-collect') && !isBackedUp(identity) && (
          <p className="warn">
            Your key exists only in this browser. <a href={links.work}>Back it up</a>
            {arranged
              ? ': if this server does not send the payment, the key is how you collect it.'
              : ', or clearing the browser costs you this payment.'}
          </p>
        )}

        <h2>The customer</h2>
        <p>
          Key <Hex value={task.customer} />.{' '}
          {standing
            ? `Posted ${count(standing.tasks, 'task')}, received ${count(standing.results, 'result')}, rejected ${standing.rejected}.`
            : ''}
        </p>
        <p className="quiet">Anyone can post, and a new key costs nothing, so a short record says little.</p>

        {trustedFlags.length > 0 && (
          <>
            <h2>Flags</h2>
            <ul className="prose-list">
              {trustedFlags.map((flag) => (
                <li key={flag.id}>
                  {flag.reasonTitle ?? 'Flagged'}
                  {flag.note.state === 'public' && `: ${flag.note.document.text}`}
                  <span className="quiet"> (server <Hex value={flag.server} />)</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </aside>

      <div className="task-main">
        {document && protocol.state === 'public' ? (
          <ProtocolView protocol={document} hash={protocol.hash} storedFiles={detail.storedFiles} />
        ) : (
          <p className="sheet empty" data-testid="no-protocol">
            {hiddenWhy()}
          </p>
        )}

        {/* Once a result is opened it is among the results below; until then, and while any of it is still to be uploaded, it is here. */}
        {mySlot && (mySlot.result.state !== 'public' || unfinished) && (
          <section id="your-result" className="yours">
            <h2>Your result</h2>
            {stage === 'to-do' &&
              (document && info ? (
                <ResultForm
                  taskId={id}
                  executor={me}
                  protocol={document}
                  limits={info.limits}
                  busy={busy}
                  onHandIn={handIn}
                />
              ) : (
                <p className="quiet">
                  The form needs the protocol, and this server does not show it. Another server of the market may: your place
                  is the same there, and you use it by restoring the backup of your key on that server's site.
                </p>
              ))}
            {stage === 'missed' && <p>Nothing was handed in before the deadline.</p>}
            {mine && unfinished && <FinishUpload record={mine} inMemory={held.current} busy={busy} onFinish={finishUpload} />}
            {mine && mySlot.result.state !== 'public' && (
              <>
                <p className="quiet">
                  {unfinished ? 'What you handed in, as this browser remembers it:' : 'Handed in and on the server. This is the copy this browser kept:'}
                </p>
                <ResultView manifest={mine.manifest} protocol={document} storedFiles={null} />
              </>
            )}
            {!mine && mySlot.resultHash !== null && mySlot.result.state !== 'public' && (
              <p className="quiet">
                Handed in with this key from another browser, or the copy kept here was cleared. It shows below once results are
                opened.
              </p>
            )}
          </section>
        )}

        <section className="results">
          <h2>Results</h2>
          {detail.slots.length === 0 ? (
            <p className="quiet">Nobody has taken this task yet.</p>
          ) : (
            <ol className="slots">
              {detail.slots.map((slot) => (
                <SlotItem
                  key={slot.id}
                  slot={slot}
                  mine={slot.executor === me}
                  protocol={document}
                  storedFiles={detail.storedFiles}
                  submissionOpen={!task.closed && now < task.submitDeadline}
                />
              ))}
            </ol>
          )}
        </section>
      </div>
    </div>
    </>
  );
}

export function TaskPage({ id }: { id: string }) {
  const loaded = useLoad(() => server.task(id), id, 5000);
  if (loaded.data === undefined) {
    return <p className={loaded.error ? 'bad' : 'quiet'}>{loaded.error ? `The task could not be loaded. ${loaded.error}` : 'Loading the task'}</p>;
  }
  if (loaded.data === null) {
    return (
      <div className="reading">
        <h1>No such task here</h1>
        <p>
          This server has not seen a task with this address. A task posted a moment ago shows up within seconds; otherwise the
          address may belong to another market.
        </p>
        <p>
          <a href={links.tasks}>All tasks</a>
        </p>
      </div>
    );
  }
  return <TaskBody key={id} detail={loaded.data} stale={loaded.error} show={loaded.set} />;
}
