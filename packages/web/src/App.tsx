// The executor's site: find a task, read its protocol, take it, hand in the
// result, collect the payment. Everything a visitor does on chain is signed
// in this page with a key that never leaves the browser.

import { lazy, Suspense } from 'react';
import { Dock, Header } from './components/Chrome';
import { PageFault } from './components/Fault';
import { CODE_URL } from './lib/code';
import { NowProvider, useTicking } from './lib/hooks';
import { links, useRoute, type Route } from './lib/router';
import { HowPage } from './pages/HowPage';
import { LandingPage } from './pages/LandingPage';
import { TaskPage } from './pages/TaskPage';
import { TasksPage } from './pages/TasksPage';
import { WorkPage } from './pages/WorkPage';
import { SessionProvider, useSession } from './session';

// The docs are read far less often than the tasks, so they come only when asked for. A page
// left open across an update of its server asks for a file that is gone.
const DocsPage = lazy(() =>
  import('./docs/DocsPage').then(
    (module) => ({ default: module.DocsPage }),
    () => ({
      default: () => (
        <p className="bad" data-testid="docs-missing">
          The docs could not be loaded. The server may have been updated since this page was opened.{' '}
          <button type="button" className="plain" onClick={() => window.location.reload()}>
            Reload the page
          </button>
        </p>
      ),
    }),
  ),
);

function Page({ route }: { route: Exclude<Route, { page: 'landing' | 'how' }> }) {
  switch (route.page) {
    case 'tasks':
      return <TasksPage />;
    case 'task':
      return <TaskPage id={route.id} />;
    case 'work':
      return <WorkPage />;
    case 'docs':
      return (
        <Suspense fallback={<p className="quiet">Opening the docs</p>}>
          <DocsPage doc={route.doc} />
        </Suspense>
      );
    case 'unknown':
      return (
        <div className="reading">
          <h1>No such page</h1>
          <p>
            <a href={links.tasks}>All tasks</a>
          </p>
        </div>
      );
  }
}

function Frame() {
  const route = useRoute();
  const { info, infoError, clockAhead } = useSession();
  const now = useTicking(clockAhead);
  // The landing page and the diagram behind it frame themselves.
  if (route.page === 'landing') return <LandingPage />;
  if (route.page === 'how') return <HowPage />;
  return (
    <NowProvider value={now}>
      <Header route={route} />
      <main>
        {info === null && infoError !== null && (
          <p className="bad" data-testid="no-server">
            This page cannot reach its server. {infoError}
          </p>
        )}
        {/* A new page starts over: a fault stays with the page it happened on. */}
        <PageFault key={JSON.stringify(route)}>
          <Page route={route} />
        </PageFault>
      </main>
      <footer className="bottom">
        effectors is <a href={CODE_URL}>open-source</a> and experimental. Nobody here checks who posts a task or who does it:{' '}
        <a href={links.docs('experiments')}>read how a task goes</a> before you take one.{' '}
        <a href={links.landing}>What effectors is</a>.
      </footer>
      <Dock />
    </NowProvider>
  );
}

export function App() {
  return (
    <SessionProvider>
      <Frame />
    </SessionProvider>
  );
}
