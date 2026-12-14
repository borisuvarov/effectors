// Where a reward goes: the address a person names, to collect it now or to have
// the server send it once review is over.

import { useState, type ReactNode } from 'react';
import { formatUsdc, readAddress } from '@effectors/protocol';
import { networkTitle } from '../lib/format';
import { useSession } from '../session';

function AddressForm({
  busy,
  button,
  note,
  testIds,
  onAddress,
}: {
  busy: boolean;
  button: ReactNode;
  note: ReactNode;
  testIds: { address: string; button: string };
  onAddress: (address: string) => void;
}) {
  const { info, payoutAddress, setPayoutAddress } = useSession();
  const [text, setText] = useState(payoutAddress ?? '');
  const [problem, setProblem] = useState<string | null>(null);

  const submit = () => {
    const wrong = setPayoutAddress(text);
    setProblem(wrong);
    const read = readAddress(text);
    if (wrong === null && 'address' in read) onAddress(read.address);
  };

  return (
    <form
      className="payout"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <label>
        Pay to this address{info ? ` on ${networkTitle(info.network)}` : ''}
        <input
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="0x…"
          spellCheck={false}
          autoComplete="off"
          data-testid={testIds.address}
        />
      </label>
      {problem && <p className="bad">{problem}</p>}
      <button type="submit" className="primary wide" disabled={busy} data-testid={testIds.button}>
        {button}
      </button>
      <p className="quiet">{note}</p>
    </form>
  );
}

const ANY_ADDRESS =
  'Any address that can hold USDC on this network: a wallet of your own, or a deposit address an exchange gives you for USDC on Base. Everyone can see which address a payment went to.';

/** Collects a reward now, from this page. */
export function Payout({ units, busy, onCollect }: { units: string; busy: boolean; onCollect: (address: string) => void }) {
  return (
    <AddressForm
      busy={busy}
      button={`Collect ${formatUsdc(BigInt(units))} USDC`}
      note={ANY_ADDRESS}
      testIds={{ address: 'payout-address', button: 'collect' }}
      onAddress={onCollect}
    />
  );
}

/** Gives the server a signed call to send the reward to an address once review is over. */
export function ArrangePayout({ busy, again, onArrange }: { busy: boolean; again: boolean; onArrange: (address: string) => void }) {
  return (
    <AddressForm
      busy={busy}
      button={again ? 'Send it here instead' : 'Have it sent here'}
      note={
        <>
          The server keeps your signed instruction and sends the reward once review is over, paying the fee.
          {again && ' The new instruction takes the place of the one before on this server.'} {ANY_ADDRESS}
        </>
      }
      testIds={{ address: 'arrange-address', button: 'arrange' }}
      onAddress={onArrange}
    />
  );
}
