// What every server and client of a market agrees on, for whoever writes a
// program against it: the contracts and their calls, the signed messages, the
// documents, and the requests a server answers.

import type { ReactNode } from 'react';
import {
  CATEGORIES,
  ESCROW_VERSION,
  FLAG_REASONS,
  MAX_MIN_PAID,
  MAX_SLOTS,
  MIN_PHOTOS,
  PHOTO_FILE_ID,
  REGISTRY_VERSION,
  RETIRED_FLAG_CODES,
} from '@effectors/protocol';
import { networkTitle } from '../../lib/format';
import { FromServer, To } from '../bits';

function Table({ head, rows }: { head: readonly string[]; rows: readonly (readonly ReactNode[])[] }) {
  return (
    <div className="scroll">
      <table className="ruled">
        <thead>
          <tr>
            {head.map((cell) => (
              <th key={cell}>{cell}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              {row.map((cell, at) => (
                <td key={at}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const c = (text: string) => <code>{text}</code>;

/** A list of coded items in the order of their codes; the site shows them in another order elsewhere. */
const byCode = <T extends { code: number }>(items: readonly T[]): T[] => [...items].sort((a, b) => a.code - b.code);

const MESSAGES = [
  ['claimSlot', 'executor', 'Claim(bytes32 taskId)'],
  ['submitResult', 'executor', 'Submit(bytes32 taskId, bytes32 resultHash)'],
  ['rejectResult', 'customer', 'Reject(bytes32 taskId, address executor, bytes32 reasonHash)'],
  ['closeTask', 'customer', 'Close(bytes32 taskId, uint8 claimed, uint8 submitted, uint64 validBefore)'],
  ['collectPayout', 'executor', 'Collect(bytes32 taskId, address recipient)'],
  ['refund', 'customer', 'Refund(bytes32 taskId, address recipient)'],
] as const;

const REQUESTS: readonly [string, ReactNode][] = [
  [
    'GET /api/config',
    'The network, the market as a signer needs it (chain id, escrow, registry, and the token with its EIP-712 name and version), the server key, the server clock, the ETH it can pay fees with, its limits, the categories and the flag reasons.',
  ],
  [
    'GET /api/tasks',
    <>
      Listed tasks, newest first. Query: {c('category')} (a code), {c('phase=open')} (only tasks with a place to take),{' '}
      {c('limit')}, {c('before')} (the {c('next')} of the previous page). With {c('customer')}, that customer's tasks
      whatever their verdict, narrowed by {c('verdict')}.
    </>,
  ],
  [
    'GET /api/tasks/{id}',
    <>
      One task: the chain record, the verdict, the protocol, the places with their result manifests and rejection notes,
      and the flags. Each document comes with a state: {c('public')}, {c('sealed')}, {c('hidden')}, {c('missing')},{' '}
      {c('invalid')} or {c('none')}. {c('payoutArranged')} on a place says whether this server keeps a payment to send
      for it.
    </>,
  ],
  [
    'GET /api/keys/{key}',
    <>
      What the contract records about a key as an executor (taken, handed in, rejected, paid) and as a customer (tasks,
      results, rejected). {c('asExecutor.paid')} is the number a task's {c('minPaid')} is checked against.
    </>,
  ],
  ['GET /api/keys/{key}/slots', <>The places a key holds, each with its task and {c('payoutArranged')}, newest first.</>],
  ['GET /api/servers', 'This server and the servers it trusts, then up to 24 others in the registry picked at random, of those whose entry is an http(s) address, and how many entries the registry holds.'],
  ['GET /api/blobs/{hash}', <>The bytes of a document or file. {c('403')} while a result is sealed, {c('404')} for anything the server does not show.</>],
  [
    'PUT /api/blobs/{hash}',
    <>
      Uploads the bytes for a hash: {c('201')} stored, {c('200')} already there, {c('404')} nothing points at the hash,{' '}
      {c('400')} wrong bytes, {c('422')} not a valid document, {c('413')} too large.
    </>,
  ],
  ['POST /api/documents/check', <>Checks a document without storing it: {c('{ ok, hash, schema }')} or {c('{ ok: false, problems }')}.</>],
  [
    'POST /api/relay',
    <>
      Body {c('{ "data": "0x…" }')}: a signed call to the escrow. The server tries it, sends it, pays the fee and answers{' '}
      {c('{ "txHash" }')} once the chain has applied it. Among the errors: {c('422')} for a call it does not send or the
      contract refuses, with the contract's reason; {c('409')} for one it was sent before; {c('429')} over its rate limit;{' '}
      {c('504')} when it was sent and not confirmed in time, which the server does not send again.
    </>,
  ],
  [
    'POST /api/payouts',
    <>
      Body {c('{ "data": "0x…" }')}: a {c('collectPayout')} call signed by the executor, for a result handed in. The server
      keeps it and sends it once the task is closed or its review is over, unless the result is rejected; a later call
      for the same place takes its place. Nothing goes on the chain now. {c('422')} for any other call or a signature
      that is not the key's, {c('404')} when the server sees no place of the key in the task, {c('409')} when the place
      has no result handed in, or is rejected or paid.
    </>,
  ],
];

export function Reference() {
  return (
    <>
      <p className="intro">
        What every server and client of a market agrees on: two contracts, the messages their keys sign, four kinds of
        document, and the requests a server answers. Enough to write a client of your own.
      </p>

      <h2>The market</h2>
      <p>
        A market is two contracts on one chain. The escrow holds tasks and the USDC locked for them. The registry lists
        the servers of the market and the flags they raise on tasks; it also stores the address of its escrow and the block
        the escrow was deployed in, so the registry's address names the whole market.
      </p>
      <p>
        Each contract sits behind an ERC-1967 proxy that the upgrade key can point at new code (<To doc="trust" />
        ). Each says what it is in a {c('VERSION')} constant, {c(ESCROW_VERSION)} and {c(REGISTRY_VERSION)}. Servers and the
        agent compare the code behind both proxies with their own build and refuse a market that runs other code.
      </p>
      <FromServer>
        {(info) => (
          <dl className="facts wide">
            <dt>Network</dt>
            <dd>
              {networkTitle(info.network)}, chain id {info.market.chainId}
            </dd>
            <dt>Registry</dt>
            <dd className="hex wrap">{info.market.registry}</dd>
            <dt>Escrow</dt>
            <dd className="hex wrap">{info.market.escrow}</dd>
            <dt>{info.market.token.symbol}</dt>
            <dd className="hex wrap">{info.market.token.address}</dd>
          </dl>
        )}
      </FromServer>

      <h2>Keys and signatures</h2>
      <p>
        Everyone is a secp256k1 key, known by its address, written in lowercase. Every call to the escrow carries the
        EIP-712 signature of the key it belongs to, so anyone may send it and pay its fee, and nobody who sends it can
        change it. That is how a server pays for people who hold no ETH. Someone who holds ETH may call with their own key
        and an empty signature instead. The domain is{' '}
        {c('{ name: "effectors escrow", version: "1", chainId, verifyingContract: escrow }')}.
      </p>
      <Table head={['Call', 'Signed by', 'Message']} rows={MESSAGES.map(([call, by, message]) => [c(call), by, c(message)])} />
      <p>
        Each signature works once, because each call changes what it acts on: a place taken, a result recorded, a reward
        paid. A signature not yet used still works for whoever holds it: a server that does not send a call may send it
        later. So a close works only while the task is as the customer saw it and until the time it names, and a
        posting's USDC authorization only until its {c('validBefore')}.
      </p>

      <h2>The life of a task</h2>
      <p>Amounts are in units of USDC, a millionth of one. Deadlines are block times, in seconds since the Unix epoch.</p>
      <ol className="prose-list">
        <li>
          {c('postTask')}: the customer publishes the hash of a protocol, a category code, the reward for one result, the
          number of places (1 to {MAX_SLOTS}), three deadlines (taking, handing in, review), the paid results a key needs (
          {c('minPaid')}, 0 to {MAX_MIN_PAID}) and a salt. The task id is{' '}
          {c('keccak256(abi.encode(keccak256("effectors:task:v1"), chainId, escrow, customer, params))')}. The contract
          takes reward × places in USDC by EIP-3009 {c('receiveWithAuthorization')} with the task id as its nonce, so the one
          signature moves the money and fixes every parameter.
        </li>
        <li>
          {c('claimSlot')}: an executor takes a free place before the first deadline. One key holds one place in a task; a
          task with {c('minPaid')} above zero takes only a key paid at least that many times.
        </li>
        <li>{c('submitResult')}: the executor records the hash of a result manifest before the second deadline.</li>
        <li>{c('rejectResult')}: while review is open, the customer rejects a result, recording the hash of a rejection note.</li>
        <li>
          {c('closeTask')}: the customer ends review early, allowed when every taken place has a result or the second
          deadline has passed. The customer names how many places are taken and how many results are in, and a time
          the call is good until: once a place is taken or a result handed in after signing, the call no longer works.
        </li>
        <li>
          {c('collectPayout')}: once review is over, the executor takes the reward for a result that was not rejected, at
          any address the signature names but the escrow's own, where the USDC would belong to nobody. The key's count of
          paid results goes up by one.
        </li>
        <li>
          {c('refund')}: once review is over, the customer takes back the reward of every place not taken, not handed in,
          or rejected, at any address but the escrow's own.
        </li>
      </ol>
      <p>
        Results open when the contract will take no more of them for the task: it is closed, the second deadline has
        passed, every place has a result, or the first deadline has passed and everyone who took a place has handed in. A
        server judges deadlines by the block time of its copy of the chain.
      </p>
      <p>
        Every change comes with an event. The contracts keep their records in mappings nobody can list; a reader that
        applies the events from the registry's start block onward holds the same records.
      </p>

      <h2>The registry</h2>
      <p>
        Servers call it from their own wallets, and the caller's address is the server's key. {c('announce(url)')} adds a
        server or changes its address; {c('withdraw()')} removes it; {c('flagTask(taskId, reason, noteHash)')} flags a task
        with a reason code and the hash of a flag note; {c('unflagTask(taskId)')} takes the flag back. Anyone can announce
        a server, so an entry proves nothing about it.
      </p>

      <h2>Codes</h2>
      <p>
        The numbers go on chain and never change meaning. Flag reasons {RETIRED_FLAG_CODES.join(', ')} are no longer given,
        and their numbers stay unused.
      </p>
      <div className="codes">
        <Table head={['Code', 'Category']} rows={byCode(CATEGORIES).map((item) => [item.code, c(item.id)])} />
        <Table head={['Code', 'Flag reason']} rows={byCode(FLAG_REASONS).map((item) => [item.code, c(item.id)])} />
      </div>

      <h2>Documents</h2>
      <p>
        A document is UTF-8 JSON
        <FromServer>{(info) => ` of at most ${info.limits.documentBytes.toLocaleString('en')} bytes on this server`}</FromServer>, and its address is
        the SHA-256 of its exact bytes, in 64 lowercase hex characters. It is written one way only: the output of{' '}
        {c('JSON.stringify(value, null, 2)')} followed by one newline. Unknown fields are refused, and so are bytes that
        parse to a valid document but are written differently.
      </p>
      <Table
        head={['Schema', 'Written by', 'The chain points at it from']}
        rows={[
          [c('effectors.protocol/1'), 'customer', 'the task'],
          [c('effectors.result/1'), 'executor', 'the place'],
          [c('effectors.rejection/1'), 'customer', 'the rejected place'],
          [c('effectors.flag-note/1'), 'server operator', 'the flag'],
        ]}
      />
      <p>
        A result manifest names its task and its executor key, so the hash of someone else's result does not fit another
        place. Each file it lists has a plain name, its SHA-256 and size, a media type, and optionally the result file of the
        protocol it answers. <To doc="protocols" /> describes the protocol document; the agent's {c('protocol_format')} gives the
        JSON Schema.
      </p>
      <p>
        Every result carries at least {MIN_PHOTOS} photos of the work in progress, each a different file, with{' '}
        {c('answers')} set to {c(PHOTO_FILE_ID)}: an id no protocol may use. A photo is a JPEG, PNG or WebP picture. Programs
        report a result with fewer as one with a problem, and the customer may reject it.
      </p>
      <p>
        A JPEG, PNG or WebP file, a photo or any other, is listed by the hash of its bytes without metadata. Taking it out
        drops parts of the file and never decodes the picture, so every program gets the same bytes:{' '}
        {c('withoutMetadata()')} in {c('packages/protocol')} does it. Of a JPEG it keeps the parts that hold the picture,
        Adobe's colour note and the orientation, written anew as the only Exif entry; of a PNG, the chunks that hold and
        describe the picture, and the orientation the same way; of a WebP, the picture, transparency and animation chunks. Exif, XMP, IPTC, comments, colour
        profiles, thumbnails and everything after the end of the picture go. A server cleans every picture it receives the
        same way and keeps it only if the cleaned bytes have the hash they were sent under, so a picture may be uploaded
        with its metadata still in it.
      </p>

      <h2>What a server stores and gives out</h2>
      <p>
        A server stores nothing on request. It takes a document only if a contract already points at its hash, and a file
        only if a stored document lists it: record the hash on chain first, then upload. A document counts only where it
        fits: a protocol of its task's category, a manifest naming the task and executor of its place, a rejection about
        that place and result, a flag note about that task and reason.
      </p>
      <p>
        It gives out a protocol, a rejection note and their files when the task is listed there; a result manifest and its
        files when the task is listed and its results are open; a flag note always. What it lacks it fetches from the other
        servers of the registry by hash, and checks like an upload.
      </p>

      <h2>Requests a server answers</h2>
      <p>
        Answers are JSON, except blobs. An error is {c('{ "error": "…" }')} with a fitting status.
      </p>
      <Table head={['Request', 'What it does']} rows={REQUESTS.map(([request, does]) => [c(request), does])} />
    </>
  );
}
