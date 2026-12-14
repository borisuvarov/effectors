// What the landing page and the diagram behind it share: the green board
// under the site's top line, and the small print at the bottom.

import { useEffect, type ReactNode } from 'react';
import { Header } from '../components/Chrome';
import { CODE_URL } from '../lib/code';
import { useLoad } from '../lib/hooks';
import { links } from '../lib/router';
import { server } from '../lib/server';
import { openTasksLine } from './open';
import './landing.css';

/** The way into the task feed, with how many tasks are open behind it. */
export function BrowseTasks() {
  const open = useLoad(() => server.tasks({ open: true, limit: 30 }), 'landing-open', 60_000);
  return (
    <p className="start">
      <a className="go" href={links.tasks} data-testid="landing-tasks">
        Browse open tasks
      </a>
      {open.data && (
        <span data-testid="landing-open">
          {openTasksLine(
            open.data.tasks.map((task) => task.reward),
            open.data.next !== null,
          )}
        </span>
      )}
    </p>
  );
}

export function LandingFrame({ page, children }: { page: 'landing' | 'how'; children: ReactNode }) {
  useEffect(() => {
    document.body.classList.add('on-landing');
    return () => document.body.classList.remove('on-landing');
  }, []);

  return (
    <div className="board">
      <Header route={{ page }} />
      <div className="landing" data-page={page} data-testid={page === 'landing' ? 'landing' : 'how'}>
        {children}

        <footer className="fine">
          Experimental, non-commercial and <a href={CODE_URL}>open-source</a>. Nobody checks who posts or runs a task, and every payment is public.{' '}
          <a href={links.docs('experiments')}>Read how a task goes</a> before you take one.
        </footer>
      </div>
    </div>
  );
}
