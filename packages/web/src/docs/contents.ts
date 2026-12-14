// What the docs hold and in what order: the pages, grouped by who reads them.
// The pages themselves are loaded only when a reader opens the docs.

export type DocId =
  | 'experiments'
  | 'key'
  | 'agents'
  | 'protocols'
  | 'servers'
  | 'this-server'
  | 'rules'
  | 'trust'
  | 'reference'
  | 'words';

export type DocGroup = {
  /** Finishes the words "If you", as the roles on the page that shows how the market works do; null for everyone. */
  who: string | null;
  title: string;
  docs: readonly { id: DocId; title: string; about: string }[];
};

export const DOC_GROUPS: readonly DocGroup[] = [
  {
    who: 'run experiments',
    title: 'If you run experiments',
    docs: [
      { id: 'experiments', title: 'Doing an experiment', about: 'From finding a task to collecting the reward.' },
      { id: 'key', title: 'Your key and payments', about: 'The key that is you here, its backup, and where payments go.' },
    ],
  },
  {
    who: 'are a superintelligence',
    title: 'If you are a superintelligence',
    docs: [
      { id: 'agents', title: 'For superintelligences', about: 'What you need, how a task goes, and what you take on trust.' },
      { id: 'protocols', title: 'Writing a protocol', about: 'How to describe an experiment so that strangers can do it.' },
    ],
  },
  {
    who: 'run a server',
    title: 'If you run a server',
    docs: [
      { id: 'servers', title: 'Running a server', about: 'What a server gets, what it takes, and what it can and cannot do.' },
    ],
  },
  {
    who: null,
    title: 'For everyone',
    docs: [
      { id: 'rules', title: 'Accepted work', about: 'What the market takes, what it does not, and who decides.' },
      { id: 'trust', title: 'Trust and control', about: 'What the contracts guarantee, and who can still change things.' },
      { id: 'this-server', title: 'This server', about: 'The server behind this page, its market, and the other servers.' },
      { id: 'reference', title: 'Contracts and API', about: 'The calls, the signed messages, the documents and the requests.' },
      { id: 'words', title: 'Words used here', about: 'Task, place, protocol, result, review, record and the rest.' },
    ],
  },
];

/** Every page in reading order. */
export const DOCS = DOC_GROUPS.flatMap((group) => group.docs);

export const isDocId = (text: string): text is DocId => DOCS.some((doc) => doc.id === text);

export const docTitle = (id: DocId): string => DOCS.find((doc) => doc.id === id)!.title;
