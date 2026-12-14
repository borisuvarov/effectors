// Small pieces used on every page.

import { useState } from 'react';
import { formatUsdc, type FileEntry } from '@effectors/protocol';
import { errorMessage, formatBytes, shorten } from '../lib/format';
import { saveBytes } from '../lib/files';
import { formatMoment, formatUtc } from '../lib/time';
import { useNow } from '../lib/hooks';
import { server } from '../lib/server';

/** A key or a hash, shortened, with the whole of it one hover away. */
export const Hex = ({ value, head = 8, tail = 6 }: { value: string; head?: number; tail?: number }) => (
  <span className="hex" title={value}>
    {shorten(value, head, tail)}
  </span>
);

/** An amount in USDC units as USDC. */
export const Usdc = ({ units }: { units: string | bigint }) => (
  <span className="money">
    {formatUsdc(BigInt(units))} <span className="money-unit">USDC</span>
  </span>
);

/** A moment on chain, in this browser's time zone; UTC on hover. */
export function Moment({ at }: { at: number }) {
  const now = useNow();
  return (
    <time dateTime={new Date(Math.min(at, 8.64e12) * 1000).toISOString()} title={formatUtc(at)}>
      {formatMoment(at, now)}
    </time>
  );
}

export const Problems = ({ title, problems }: { title: string; problems: string[] }) =>
  problems.length === 0 ? null : (
    <div className="problems" role="alert" data-testid="problems">
      <p>{title}</p>
      <ul>
        {problems.map((problem) => (
          <li key={problem}>{problem}</li>
        ))}
      </ul>
    </div>
  );

/**
 * One file of a document. With `where: 'here'` it comes with a button that
 * downloads it; the bytes are checked against the hash the document gives
 * before they are saved.
 */
export function FileRow({
  file,
  where,
  note,
}: {
  file: FileEntry;
  /** `here`: this server can hand it over. `absent`: it cannot. `unknown`: nobody can tell yet. */
  where: 'here' | 'absent' | 'unknown';
  note?: string | undefined;
}) {
  const [state, setState] = useState<'idle' | 'loading' | { error: string }>('idle');
  const download = async () => {
    setState('loading');
    try {
      saveBytes(file.name, await server.download(file.sha256));
      setState('idle');
    } catch (error) {
      setState({ error: errorMessage(error) });
    }
  };
  return (
    <li className="file" data-testid="file">
      <div>
        <span className="file-name">{file.name}</span> <span className="quiet">{formatBytes(file.size)}</span>
        {note && <div className="quiet">{note}</div>}
        {file.description && <div className="quiet">{file.description}</div>}
        {typeof state === 'object' && <div className="bad">Not downloaded. {state.error}</div>}
      </div>
      {where === 'here' && (
        <button className="plain" onClick={() => void download()} disabled={state === 'loading'}>
          {state === 'loading' ? 'Downloading' : 'Download'}
        </button>
      )}
      {where === 'absent' && <span className="quiet">not on this server</span>}
    </li>
  );
}
