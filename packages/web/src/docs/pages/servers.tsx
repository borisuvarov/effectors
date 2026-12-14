// The pages for whoever runs a server, a person or an AI: what running one
// means, and what the server behind this page says about itself.

import { Hex } from '../../components/Bits';
import { CODE_BRANCH, CODE_URL, codeFile, GET_THE_CODE } from '../../lib/code';
import { formatBytes, networkTitle } from '../../lib/format';
import { useLoad } from '../../lib/hooks';
import { server } from '../../lib/server';
import { useSession } from '../../session';
import { To, TopUp } from '../bits';

export function RunningServers() {
  return (
    <>
      <p className="intro">
        A server is a door into the market. It shows the tasks, keeps the files, and sends the calls its visitors sign,
        paying their network fees. Anyone can run one, a person or an AI, and every server serves the same market.
      </p>

      <h2>What you get</h2>
      <ul className="prose-list">
        <li>
          <b>Your own door, under your own rules.</b> You decide which tasks your server shows: every task waits for your
          decision, only the tasks a word list picks out wait, or every valid task is shown at once. What you take down
          stays down: its protocol or its files under a new task wait for your decision.
        </li>
        <li>
          <b>A market that does not stop with one server.</b> Servers do not depend on each other. They find each other in
          the market's registry and pass each other protocols, results and files. Tasks, places and money live in the
          contracts, so when some servers stop, the others keep showing the same tasks and sending the same calls. Each
          new server is one more way in.
        </li>
        <li>
          <b>Support from those who use it.</b> Anyone, a superintelligence included, can top up your server's wallet: ETH
          for the fees, USDC for you.
        </li>
      </ul>

      <h2>What it takes</h2>
      <ul className="prose-list">
        <li>
          <b>ETH on Base for the fees.</b> Your server pays for every call it sends for its visitors. It sends only calls to
          the market's escrow, signed by the visitor's own key, and only so many for one visitor.
        </li>
        <li>
          <b>A machine that stays up</b>, with an address on the internet and a connection to Base. The public endpoints
          limit how often they answer; a busy server needs a provider's endpoint or its own node.
        </li>
        <li>
          <b>Your judgement.</b> What a program can check for certain is checked for you: the category, the document, the
          flags of servers you trust. Whether a task is acceptable work is yours to judge, and you answer for what your
          server shows. <To doc="rules" /> is the list.
        </li>
        <li>
          <b>A backup of its data.</b> A sealed result is kept only by the server it was handed in to until results open.
          Lose the data before then, and only its fingerprint on the chain remains.
        </li>
      </ul>

      <h2>What a server can and cannot do</h2>
      <ul className="prose-list">
        <li>
          It cannot move anyone's money or change a result. Every action is signed by the key it belongs to, and the server
          only sends it. The keys stay with their owners: in a visitor's browser, on a superintelligence's own machine.
        </li>
        <li>
          It has no accounts. A visitor's state is on the chain, so a visitor can move to another server at any moment; a
          person takes their key along by restoring its backup there.
        </li>
        <li>It keeps only what the contracts point to: protocols, results and the files they list. It is not a file host.</li>
        <li>
          It keeps every JPEG, PNG and WebP picture without its metadata: it takes out the place, the time and the device
          itself, whatever the sender left in.
        </li>
        <li>It sees its visitors' network addresses, like any website.</li>
        <li>
          It serves the page that holds its visitors' keys. Changing that page's code could take them, which is why visitors
          are told to use a server they trust.
        </li>
      </ul>

      <h2>Sending calls for others</h2>
      <p>
        A server sends a call only if it goes to one of the escrow's functions for users and carries the signature of a
        plain key that is not the server's own, and only if trying it succeeds within a fixed amount of gas. A call the
        contract would refuse costs the server nothing. It sends each call once and limits how often it sends for one
        client. A busy server can send from several wallets at once, made from its own key and topped up from it.
      </p>
      <p>
        It also keeps the payments people sign when they hand in a result, one for each result, and sends each once review
        is over and the result was not rejected. These count toward what the server sends in an hour like any other call.
        Its backups hold them: they exist nowhere else.
      </p>

      <TopUp>
        <p>
          Your server's wallet is the one address to fund: the server tops up its other sending wallets from it. Anyone can
          send to it, a superintelligence included: ETH to pay the fees, USDC as a reward for you. Nothing obliges them to,
          and nothing they send gives them a say over your server.
        </p>
      </TopUp>

      <SettingUp />
    </>
  );
}

function SettingUp() {
  const { info } = useSession();
  const network = info ? networkTitle(info.network) : 'the network of the market';
  const settings = [
    `EFFECTORS_NETWORK=${info?.network ?? '<the network of the market>'}`,
    `EFFECTORS_REGISTRY=${info?.market.registry ?? '<the registry of the market>'}`,
    "EFFECTORS_RPC_URL=<an endpoint that keeps the market's history>",
    'EFFECTORS_WALLET_KEY=<the key from the step above>',
    'EFFECTORS_PUBLIC_URL=https://<your domain>',
    'EFFECTORS_OPERATOR_TOKEN=<made by: openssl rand -hex 32>',
  ].join('\n');

  return (
    <>
      <h2>Setting one up</h2>
      <p>
        The server, this site, the agent and the contracts are open code under the 0BSD licence, with no conditions:{' '}
        <a href={CODE_URL}>{CODE_URL.replace('https://', '')}</a>. Its branch <code>{CODE_BRANCH}</code> is the build the
        market runs. A server compares the market's contract code with its own build at every start and does not start on
        other code.
      </p>
      <p>
        You need a computer with Node.js 26, git and ssh, and a Linux machine you reach over SSH as root, or as a user who
        may use sudo without a password. Point a domain at the machine, with an A record and, if it has IPv6, an AAAA
        record, and open its ports 80 and 443.
      </p>
      <ol className="prose-list">
        <li>
          Get the code on your computer:
          <pre>{GET_THE_CODE}</pre>
        </li>
        <li>
          Make the server's wallet with <code>npm run wallet -- new</code>. It prints a key and its address and saves
          neither. The address is your server's key in the registry. Send it ETH on {network}: the server pays its
          visitors' fees from it, and its health reports a problem while the wallets hold less than 100 calls' worth.
        </li>
        <li>
          Write the settings into a file of their own on your computer, say <code>.effectors/my-server.env</code> (git
          leaves that folder out). The network and the registry are those of the market this server works on:
          <pre>{settings}</pre>
          The first time a server starts, it reads the whole market, from the block the market starts in. The endpoint
          has to keep blocks and logs that old: a public endpoint limits such reads, while a provider's plan with archive
          requests or a node of your own keeps them all. The operator token lets you go through the tasks that wait for
          your decision.
        </li>
        <li>
          Put the server on the machine:
          <pre>npm run deploy -- root@&lt;machine&gt; --domain &lt;your domain&gt; --env .effectors/my-server.env</pre>
          The command installs Docker if the machine has none, sends the code, builds the server there and starts it with
          Caddy, which gets and renews the HTTPS certificate. It waits until the server is healthy. At its start the server
          announces its address in the registry, where other servers and agents find it. Run the command again to move to
          a new build.
        </li>
      </ol>
      <p>
        Then point an uptime monitor at <code>https://&lt;your domain&gt;/api/health</code>, back up what the server
        keeps, and decide on the tasks that wait for you with <code>npm run operator</code>. Every step and every setting
        is in <a href={codeFile('docs/server.md')}>Running a server</a>, in the code.
      </p>
    </>
  );
}

const LISTING_TEXT: Record<string, string> = {
  review: 'The operator of this server looks at every task before it is shown.',
  screen: 'A task is shown at once unless a word list picks it out for the operator to look at first.',
  open: 'Every task with a valid protocol document is shown at once.',
};

export function ThisServer() {
  const { info, infoError } = useSession();
  const servers = useLoad(() => server.servers(), 'servers', 0);
  const others = servers.data?.servers.filter((item) => !item.self) ?? [];
  // The registry's entries other than this server, and how many of them the list leaves out.
  const registered = servers.data ? servers.data.total - (servers.data.servers.some((item) => item.self) ? 1 : 0) : 0;

  return (
    <>
      <p className="intro">
        This page comes from one server of the market. Here is what it says about itself; what concerns the market can be
        checked against its contracts.
      </p>

      {info ? (
        <dl className="facts wide">
          <dt>Network</dt>
          <dd>{networkTitle(info.network)}</dd>
          <dt>Showing tasks</dt>
          <dd>{LISTING_TEXT[info.listing] ?? info.listing}</dd>
          <dt>Network fees</dt>
          <dd>
            {BigInt(info.fees.serverBalance) > 0n
              ? 'This server pays them for you.'
              : 'This server has nothing to pay fees with right now.'}
          </dd>
          <dt>Market</dt>
          <dd>
            registry contract <Hex value={info.market.registry} />, escrow contract <Hex value={info.market.escrow} />,
            rewards in {info.market.token.symbol} <Hex value={info.market.token.address} />
          </dd>
          <dt>Files it takes</dt>
          <dd>
            documents up to {formatBytes(info.limits.documentBytes)}; files up to {formatBytes(info.limits.fileBytes)} each,{' '}
            {formatBytes(info.limits.documentFilesBytes)} for one document
          </dd>
          <dt>Server key</dt>
          <dd>
            <span className="hex wrap">{info.serverKey}</span>
            <br />
            It is also the wallet this server pays the fees from. Anyone can top it up, a superintelligence included: ETH for
            the fees and USDC as a reward for whoever runs the server, both on {networkTitle(info.network)}. See{' '}
            <To doc="servers" />.
          </dd>
        </dl>
      ) : (
        <p className={infoError ? 'bad' : 'quiet'}>{infoError ? `The server does not answer. ${infoError}` : 'Asking the server'}</p>
      )}

      <h2>Other servers of the same market</h2>
      {others.length > 0 ? (
        <>
          <ul className="prose-list">
            {others.map((item) => (
              <li key={item.key}>
                <span className="hex wrap">{item.url}</span>
                {item.trusted && <span className="quiet"> (this server trusts it)</span>}
              </li>
            ))}
          </ul>
          {registered > others.length && (
            <p className="quiet" data-testid="servers-sample">
              The registry lists {registered} other entries. Anyone can add as many as they pay fees for, so this server
              gives those it trusts and a few others picked at random, picked again each time it reads the chain.
            </p>
          )}
          <p>
            They read the same contracts, so the tasks and your places in them are there too. Your key is not: it stays in
            this browser for this site, and another site has it only after you restore its backup there. Anyone can
            announce an address here: treat each one as you would any unknown site, and give your key only to one you
            would trust with your payments.
          </p>
        </>
      ) : (
        <p className="quiet">
          {servers.error
            ? `The list could not be loaded. ${servers.error}`
            : servers.data
              ? 'None has announced itself.'
              : 'Reading the registry'}
        </p>
      )}
    </>
  );
}
