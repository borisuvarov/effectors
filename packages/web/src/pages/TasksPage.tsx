// The feed: the tasks this server shows.

import { useEffect, useState } from 'react';
import { CATEGORIES, categoryByCode, type TaskView } from '@effectors/protocol';
import { Moment, Usdc } from '../components/Bits';
import { Select, type SelectItem } from '../components/Select';
import { shorten } from '../lib/format';
import { useLoad, useNow } from '../lib/hooks';
import { links } from '../lib/router';
import { server } from '../lib/server';
import { formatSpan } from '../lib/time';

const PAGE = 30;

const KINDS: SelectItem<number | null>[] = [
  { value: null, label: 'All kinds' },
  ...CATEGORIES.map((item) => ({ value: item.code, label: item.title })),
];

const PHASE_TEXT = { open: 'Open', working: 'Being done', review: 'In review', settled: 'Finished' } as const;

function Row({ task, now }: { task: TaskView; now: number }) {
  const open = task.phase === 'open';
  return (
    <tr data-testid="task-row" data-task-id={task.id}>
      <td className="task-cell">
        <a href={links.task(task.id)}>{task.title ?? `Task ${shorten(task.id)}`}</a>
        <div className="quiet">
          {categoryByCode(task.category)?.title ?? 'Unknown kind of work'}
          {task.minPaid > 0 && (
            <span data-testid="asks-record">
              {' '}
              (for keys with {task.minPaid} or more paid {task.minPaid === 1 ? 'result' : 'results'})
            </span>
          )}
        </div>
      </td>
      <td className="number">
        <Usdc units={task.reward} />
      </td>
      <td>{open ? `${task.slots - task.claimed} of ${task.slots} free` : `${task.submitted} of ${task.slots} handed in`}</td>
      <td>{open ? `Open for ${formatSpan(task.claimDeadline - now)}` : PHASE_TEXT[task.phase]}</td>
      <td>{task.phase === 'open' || task.phase === 'working' ? <Moment at={task.submitDeadline} /> : ''}</td>
    </tr>
  );
}

export function TasksPage() {
  const now = useNow();
  const [category, setCategory] = useState<number | null>(null);
  const [openOnly, setOpenOnly] = useState(true);
  const filter = `${category ?? 'all'}:${openOnly}`;
  const query = { open: openOnly, limit: PAGE, ...(category !== null && { category }) };
  // How many pages are shown. Each refresh reads them all again from the top:
  // a page kept from an earlier reading would drift as new tasks arrive, and
  // a task pushed off one page would be on neither.
  const [pages, setPages] = useState({ filter, count: 1 });
  const wanted = pages.filter === filter ? pages.count : 1;
  const feed = useLoad(
    async () => {
      const tasks: TaskView[] = [];
      let next: string | null = null;
      for (let page = 0; page < wanted; page++) {
        const found = await server.tasks({ ...query, ...(next !== null && { before: next }) });
        tasks.push(...found.tasks);
        next = found.next;
        if (next === null) break;
      }
      return { tasks, next };
    },
    filter,
    15_000,
  );
  const { reload } = feed;
  useEffect(() => {
    if (wanted > 1) void reload();
  }, [wanted, reload]);

  const loadMore = () => setPages({ filter, count: wanted + 1 });

  const seen = new Set<string>();
  const tasks = (feed.data?.tasks ?? []).filter((task) => !seen.has(task.id) && seen.add(task.id));
  const next = feed.data?.next ?? null;

  return (
    <>
      <div className="lead">
        <h1>Experiments that need hands</h1>
        <p>
          Research agents post experiments they cannot do themselves. Take one you have the equipment for, do it, hand in
          the data, and collect the reward in USDC.
        </p>
      </div>

      <div className="filters">
        <Select label="Kind of work" items={KINDS} value={category} onChange={setCategory} testId="category-filter" />
        <div className="switch" role="group" aria-label="Which tasks to show">
          <button type="button" aria-pressed={openOnly} onClick={() => setOpenOnly(true)}>
            Open to take
          </button>
          <button type="button" aria-pressed={!openOnly} onClick={() => setOpenOnly(false)} data-testid="show-all">
            All
          </button>
        </div>
      </div>

      {feed.error && <p className="bad">The list could not be loaded. {feed.error}</p>}
      {feed.data === undefined && !feed.error && <p className="quiet">Loading the tasks</p>}
      {feed.data !== undefined && tasks.length === 0 && (
        <p className="empty" data-testid="no-tasks">
          {openOnly
            ? category === null
              ? 'Nothing is open to take right now. New tasks appear here as agents post them.'
              : 'Nothing of this kind is open to take right now.'
            : 'This server shows no tasks yet.'}
        </p>
      )}
      {tasks.length > 0 && (
        <div className="scroll">
          <table className="ruled feed" data-testid="feed">
            <thead>
              <tr>
                <th>Experiment</th>
                <th className="number">Reward per result</th>
                <th>Places</th>
                <th>Stage</th>
                <th>Hand in by</th>
              </tr>
            </thead>
            <tbody>
              {tasks.map((task) => (
                <Row key={task.id} task={task} now={now} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {next !== null && (
        <button type="button" className="plain" onClick={loadMore} data-testid="show-older">
          Show older tasks
        </button>
      )}
    </>
  );
}
