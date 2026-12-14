// The site's pages live behind the "#" of the address, so any server that
// serves the files can host it without knowing its routes.

import { useEffect, useState } from 'react';
import { isHash } from '@effectors/protocol';
import { isDocId, type DocId } from '../docs/contents';

export type Route =
  | { page: 'landing' }
  | { page: 'how' }
  /** The docs: one of their pages, or with none the page that leads to them. */
  | { page: 'docs'; doc: DocId | null }
  | { page: 'tasks' }
  | { page: 'task'; id: string }
  | { page: 'work' }
  | { page: 'unknown' };

export const links = {
  landing: '#/intro',
  how: '#/how',
  docs: (doc?: DocId) => (doc ? `#/docs/${doc}` : '#/docs'),
  tasks: '#/',
  task: (id: string) => `#/tasks/${id}`,
  work: '#/work',
};

export function parseRoute(hash: string): Route {
  // An address with nothing after it is where a newcomer arrives.
  if (hash === '' || hash === '#') return { page: 'landing' };
  const path = hash.replace(/^#/, '').replace(/\/+$/, '') || '/';
  if (path === '/') return { page: 'tasks' };
  if (path === '/intro') return { page: 'landing' };
  if (path === '/how') return { page: 'how' };
  if (path === '/docs') return { page: 'docs', doc: null };
  const doc = /^\/docs\/([^/]+)$/.exec(path)?.[1];
  if (doc !== undefined && isDocId(doc)) return { page: 'docs', doc };
  if (path === '/work') return { page: 'work' };
  // What the docs' page about this server was called before it was part of them.
  if (path === '/market') return { page: 'docs', doc: 'this-server' };
  const task = /^\/tasks\/([^/]+)$/.exec(path);
  if (task && isHash(task[1]!)) return { page: 'task', id: task[1]! };
  return { page: 'unknown' };
}

export function useRoute(): Route {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const onChange = () => {
      setHash(window.location.hash);
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return parseRoute(hash);
}
