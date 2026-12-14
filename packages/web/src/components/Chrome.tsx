// What frames every page: the header, and the line that says what is going on.

import { links, type Route } from '../lib/router';
import { useSession } from '../session';
import { Hex } from './Bits';
import { Logo } from './Logo';

const networkName = (name: string): string => (name === 'local' ? 'local test network' : `test network: ${name}`);

/**
 * The line at the top, the same on every page: the logo and the pages on the
 * left, in the same place everywhere. The pages a visitor works on add, on
 * the right, the network when it is a test one and the visitor's key.
 */
export function Header({ route }: { route: Route }) {
  const { info, identity } = useSession();
  const current = (pages: Route['page'][]) => (pages.includes(route.page) ? 'page' : undefined);
  const working = route.page !== 'landing' && route.page !== 'how';
  return (
    <header className="top">
      <div className="top-inner">
        <Logo href={links.landing} />
        <nav aria-label="Pages">
          <a href={links.tasks} aria-current={current(['tasks', 'task'])}>
            Tasks
          </a>
          <a href={links.work} aria-current={current(['work'])} data-testid="nav-work">
            My work
          </a>
          <a href={links.how} aria-current={current(['how'])}>
            How it works
          </a>
          <a href={links.docs()} aria-current={current(['docs'])} data-testid="nav-docs">
            Docs
          </a>
        </nav>
        {working && (
          <div className="top-own">
            {info && info.network !== 'base' && (
              <span className="network" title="USDC on this network is for testing and has no value" data-testid="network">
                {networkName(info.network)}
              </span>
            )}
            <a className="key-link" href={links.work} title="Your key: how the market knows you" data-testid="key-link">
              <Hex value={identity.executorKey} head={8} tail={4} />
            </a>
          </div>
        )}
      </div>
    </header>
  );
}

/** What is being done right now, and how the last things went. */
export function Dock() {
  const { activity, notices, dismiss } = useSession();
  if (activity === null && notices.length === 0) return null;
  return (
    <div className="dock" aria-live="polite">
      {notices.map((notice) => (
        <div key={notice.id} className={`notice ${notice.kind}`} data-testid="notice" data-kind={notice.kind}>
          <span>{notice.text}</span>
          <button type="button" onClick={() => dismiss(notice.id)} aria-label="Dismiss this message">
            ×
          </button>
        </div>
      ))}
      {activity !== null && (
        <div className="activity" data-testid="activity">
          {activity}…
        </div>
      )}
    </div>
  );
}
