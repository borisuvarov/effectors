// The docs: a list of their pages on the side, the page being read, and the
// way on to the next one. Loaded only when a reader opens them.

import { useEffect, type ReactNode } from 'react';
import { links } from '../lib/router';
import { DOC_GROUPS, DOCS, docTitle, type DocId } from './contents';
import { ForAgents, WritingProtocols } from './pages/agents';
import { Overview } from './pages/overview';
import { DoingExperiments, KeyAndPayments } from './pages/people';
import { Reference } from './pages/reference';
import { AcceptedWork, TrustAndControl, Words } from './pages/market';
import { RunningServers, ThisServer } from './pages/servers';

const PAGES: Record<DocId, () => ReactNode> = {
  experiments: DoingExperiments,
  key: KeyAndPayments,
  agents: ForAgents,
  protocols: WritingProtocols,
  servers: RunningServers,
  'this-server': ThisServer,
  rules: AcceptedWork,
  trust: TrustAndControl,
  reference: Reference,
  words: Words,
};

function Contents({ doc }: { doc: DocId | null }) {
  const current = (id: DocId | null) => (id === doc ? 'page' : undefined);
  return (
    <nav className="docs-nav" aria-label="Docs">
      <a className="docs-home" href={links.docs()} aria-current={current(null)}>
        Overview
      </a>
      {DOC_GROUPS.map((group) => (
        <div key={group.title} className="docs-group">
          <p id={`docs-group-${group.docs[0]!.id}`}>{group.title}</p>
          <ul aria-labelledby={`docs-group-${group.docs[0]!.id}`}>
            {group.docs.map((item) => (
              <li key={item.id}>
                <a href={links.docs(item.id)} aria-current={current(item.id)} data-testid={`docs-nav-${item.id}`}>
                  {item.title}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}

/** The pages before and after this one, in the order of the list. */
function Turn({ doc }: { doc: DocId | null }) {
  const at = doc === null ? -1 : DOCS.findIndex((item) => item.id === doc);
  const before = at === -1 ? null : at === 0 ? 'overview' : DOCS[at - 1]!;
  const after = DOCS[at + 1] ?? null;
  return (
    <nav className="docs-turn" aria-label="Previous and next page">
      {before && (
        <a rel="prev" href={before === 'overview' ? links.docs() : links.docs(before.id)}>
          <span>Previous</span>
          {before === 'overview' ? 'Overview' : before.title}
        </a>
      )}
      {after && (
        <a rel="next" href={links.docs(after.id)}>
          <span>Next</span>
          {after.title}
        </a>
      )}
    </nav>
  );
}

export function DocsPage({ doc }: { doc: DocId | null }) {
  const Page = doc === null ? Overview : PAGES[doc];
  const title = doc === null ? 'Docs' : docTitle(doc);
  useEffect(() => {
    const before = document.title;
    document.title = `${title} – effectors`;
    return () => {
      document.title = before;
    };
  }, [title]);
  return (
    <div className="docs">
      <Contents doc={doc} />
      <article className="reading docs-page" data-testid={`doc-${doc ?? 'overview'}`}>
        <h1>{title}</h1>
        <Page />
        <Turn doc={doc} />
      </article>
    </div>
  );
}
