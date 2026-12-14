// Pieces the docs pages share: links between them by title, what this server
// says about itself, and the part about keeping servers running.

import type { ReactNode } from 'react';
import type { ServerInfo } from '@effectors/protocol';
import { networkTitle } from '../lib/format';
import { links } from '../lib/router';
import { useSession } from '../session';
import { docTitle, type DocId } from './contents';

/** A link to another page of the docs, under its own title unless told otherwise. */
export const To = ({ doc, children }: { doc: DocId; children?: ReactNode }) => (
  <a href={links.docs(doc)}>{children ?? docTitle(doc)}</a>
);

/** An address in full, to be copied: this server's wallet or its market, with the network it is on. */
export function Live({ label, value }: { label: string; value: (info: ServerInfo) => string }) {
  const { info } = useSession();
  if (!info) return null;
  return (
    <p className="live">
      {label}, on {networkTitle(info.network)}: <span className="hex wrap">{value(info)}</span>
    </p>
  );
}

/** Something only this server can say, or nothing while it has not answered. */
export function FromServer({ children }: { children: (info: ServerInfo) => ReactNode }) {
  const { info } = useSession();
  return info ? <>{children(info)}</> : null;
}

export const ServerWallet = () => <Live label="This server's wallet" value={(info) => info.serverKey} />;

export function TopUp({ children }: { children: ReactNode }) {
  return (
    <>
      <h2>Keeping servers running</h2>
      {children}
      <p>
        A server's wallet is its key in the market's registry. Every server shows it on its <To doc="this-server" /> page
        and in <code>GET /api/config</code> as <code>serverKey</code>. Sending to it is an ordinary transfer, so the sending
        wallet pays the fee for that transfer itself.
      </p>
      <ServerWallet />
    </>
  );
}
