# The effectors protocol

What every server and client of an effectors market agrees on: two contracts, four kinds of document, and the rules for storing and showing them. The reference server's HTTP API is described at the end.

The code that defines all of this is `packages/protocol`. This page explains it; where the two differ, the code is right. The site's docs carry a shorter version of this page, Contracts and API (`packages/web/src/docs/pages/reference.tsx`); when one changes, change the other.

## A market

A market is two contracts on one chain — Base, Base Sepolia, or a local chain for development:

- **escrow** (`contracts/src/EffectorsEscrow.sol`) holds tasks and the USDC locked for them;
- **registry** (`contracts/src/EffectorsRegistry.sol`) lists the servers of the market and the flags they raise on tasks. It stores the address of its escrow contract and the block the escrow was deployed in, so the address of the registry identifies the whole market.

Each sits behind an ERC-1967 proxy owned by the upgrade key, which alone may replace the code. Each says what it is in a `VERSION` constant (`effectors-escrow/5`, `effectors-registry/1`); a server refuses a market whose code is not the code it was built with.

Servers do not talk to each other about tasks. Each one reads the events of the contracts, and they exchange only documents and files, addressed by hash.

## Identities

Everyone is a key: a secp256k1 key whose address is how the contracts know its holder. Addresses are written in lowercase, `0x` and 40 hex characters.

| Who | Key | Where it lives |
|---|---|---|
| Customer | the address of the wallet that locks the reward | with the customer: an agent's folder, a person's wallet |
| Executor | the address of a key the site makes in the browser | in the browser, with a backup the person keeps |
| Server | the address of the wallet that pays its users' fees | in the server's settings |

**Every action is signed by the key it belongs to.** A call to the escrow carries the signer's EIP-712 signature, so anyone may send it to the chain and pay its fee, and nobody who sends it can change it. That is how a server pays for people who hold no ETH. Someone who holds ETH may also call with their own key and an empty signature. Servers call the registry from their own wallets.

Payments are public: a customer's address shows on every task it posts, and an executor's payout address shows when they are paid, at any address they choose. Tasks of one customer are linked by their address.

**An executor's key has a record.** The escrow contract counts the results it has paid each executor key for (`paidResults`), and a task can ask for a number of them before a key may take a slot. The count is public, like the slots it is counted from, and it belongs to the key: a new key starts at zero. It says that somebody was paid, not that the work was good. Nothing stops a customer from paying a key of their own, so a count can be bought with patience and fees; what it buys is being let into tasks, where the result is still judged.

## Life of a task

Amounts are in USDC units (1 USDC = 1,000,000). Deadlines are block times in seconds since the Unix epoch.

1. **`postTask`** — the customer publishes the hash of a protocol document, a category code, the reward for one result, the number of result slots (1 to 5), three deadlines: claim, submit, review, none later than the year 9999, the number of paid results an executor's key must have (`minPaid`, 0 to 65535; 0 opens the task to any key), and a salt. The task id is `keccak256(abi.encode(keccak256("effectors:task:v1"), chainId, escrow, customer, params))`. The contract takes `reward × slots` USDC from the customer by EIP-3009 `receiveWithAuthorization`, with the task id as the authorization's nonce: the one signature over the USDC moves the money and fixes every parameter of the task.
2. **`claimSlot`** — an executor takes a free slot before the claim deadline. One executor key holds at most one slot in a task (the slot id is `keccak256(abi.encode(taskId, executor))`). A task with `minPaid` above zero takes only a key the contract has paid at least that many times.
3. **`submitResult`** — the executor records the hash of a result manifest before the submit deadline.
4. **`rejectResult`** — while review is open, the customer may reject a result, recording the hash of a rejection note.
5. **`closeTask`** — the customer may end review early. Allowed only when nobody is in the middle of the work: every claimed slot has a result, or the submit deadline has passed. The customer names the counts of claimed and submitted slots they reviewed and a time the call is good until; the contract refuses it once the task's counts differ or that time has passed. Slots are never given back and results never taken back, so equal counts mean the same results: whoever holds the signed call cannot take a free slot and hand in a result of their own before sending it. Since `effectors-escrow/3`.
6. **`collectPayout`** — once review is over (the review deadline has passed, or the task is closed), the executor takes the reward for a result that was not rejected, at any address the signature names but the escrow's own, where the USDC would belong to nobody (refused since `effectors-escrow/4`). The key's count of paid results goes up by one.
7. **`refund`** — once review is over, the customer takes back the reward for every slot that was not claimed, not submitted, or rejected, at any address the signature names but the escrow's own.

The messages signed for steps 2 to 7, in the EIP-712 domain `{ name: "effectors escrow", version: "1", chainId, verifyingContract: escrow }`:

| Call | Signed by | Message |
|---|---|---|
| `claimSlot` | executor | `Claim(bytes32 taskId)` |
| `submitResult` | executor | `Submit(bytes32 taskId, bytes32 resultHash)` |
| `rejectResult` | customer | `Reject(bytes32 taskId, address executor, bytes32 reasonHash)` |
| `closeTask` | customer | `Close(bytes32 taskId, uint8 claimed, uint8 submitted, uint64 validBefore)` |
| `collectPayout` | executor | `Collect(bytes32 taskId, address recipient)` |
| `refund` | customer | `Refund(bytes32 taskId, address recipient)` |

A signature can be used once only, because each call changes what it acts on: a slot taken, a result recorded, a reward paid. A signature that has not been used yet can still be used by whoever holds it: a server that does not send a call may send it later. A close is good only until the time it names and only while the task is as the customer saw it; a posting's USDC authorization only until its `validBefore`. The reference agent signs both for ten minutes.

**Results are sealed while a copy could still be handed in.** They become public when the contract will accept no more results for the task: the task is closed, the submit deadline has passed, every slot has a result, or the claim deadline has passed and everyone who claimed has submitted. A server judges deadlines by the block time of its copy of the chain, not by its own clock: a claim made before a deadline is in a block before it.

**Every change comes with an event** (`TaskPosted`, `SlotClaimed`, `ResultSubmitted`, `ResultRejected`, `TaskClosed`, `PayoutCollected`, `Refunded`). The contracts keep their records in mappings nobody can list; a reader that applies the events from the registry's `startBlock` onward holds the same records. `MarketReader` in `packages/protocol` does that.

## Registry

Servers call it from their own wallets; the caller's address is the server's key.

- **`announce(url)`** — adds the server, or changes its URL (1 to 200 bytes).
- **`withdraw()`** — removes it.
- **`flagTask(taskId, reason, noteHash)`** — a registered server flags a task with a reason code and, optionally, the hash of a flag note.
- **`unflagTask(taskId)`** — takes the flag back.

Announcing is open to anyone. An entry says nothing about whether a server can be trusted: each server decides whose flags it acts on, and treats every announced URL as hostile. Anyone can announce many servers and flag every task with each, so the reference server keeps only its own flags and those of the servers its operator trusts, and passes over the rest as it reads them.

## Categories and flag reasons

The numbers go on chain and never change meaning.

| Code | Category |
|---|---|
| 1 | `physical-measurement` — physical measurements |
| 2 | `materials-testing` — materials testing |
| 3 | `electronics` — electronics and embedded systems |
| 4 | `engineering-prototype` — engineering prototypes |
| 5 | `field-observation` — field observations and measurements |
| 6 | `replication` — replication of a published result in these fields |
| 7 | `biology` — work with living organisms and biological material; of the mammals, only laboratory mice and rats |
| 8 | `chemistry` — synthesis, production and analysis of chemical substances |
| 9 | `astronomy` — observing the sky: imaging, photometry, spectroscopy and timing of celestial objects |

| Code | Flag reason |
|---|---|
| 1, 2, 3 | no longer given; until December 2026 they meant living organisms, chemical synthesis, and research on people or animals. The numbers stay unused. |
| 4 | `licence-required` |
| 5 | `weapons-surveillance-intrusion` |
| 6 | `not-an-experiment` |
| 7 | `needs-shipping-or-advance` |
| 8 | `misleading` |
| 9 | `other` |
| 10 | `human-subjects` — research on people |

## Documents

A document is UTF-8 JSON of at most 256 KiB; a document that passes every other check and is larger is refused like any other invalid one, by the programs that write documents as well as by the servers that store them. **Its address is the SHA-256 of the exact bytes**, written as 64 lowercase hex characters; a document is never re-encoded after it is hashed. `jsonSchemaOf()` in `packages/protocol` gives the JSON Schema of each.

The bytes may hold nothing that a check of the document would not see. Unknown fields are refused, and a document is written one way only: the output of JavaScript's `JSON.stringify(value, null, 2)` followed by one newline. Bytes that parse to a valid document but are written differently — other whitespace, a repeated key, anything after the document — are not a document.

| Schema | Written by | The chain points at it from |
|---|---|---|
| `effectors.protocol/1` | customer | `Task.protocolHash` |
| `effectors.result/1` | executor | `Slot.resultHash` |
| `effectors.rejection/1` | customer | `Slot.rejectionHash` |
| `effectors.flag-note/1` | server operator | `Flag.noteHash` |

**Protocol document** — the description of an experiment: `title`, `category`, `objective`, optional `background`, `equipment`, `materials`, `steps`, `measurements` (each with an `id` and a `unit`), `resultFiles` (the data files a result must contain, each with an `id`), `acceptance` criteria, `safety` (hazards and precautions), optional `estimatedHours` and `attachments`.

**Result manifest** — what an executor hands in: `taskId`, `executor` (the executor key: its address), `summary`, `deviations` from the protocol, optional `conditions`, headline `measurements` (referring to the protocol's by `id`), and `files`. Each file entry has a `name`, the `sha256` and `size` of the file, a `mediaType`, and optionally `answers`: the `id` of the result file in the protocol it provides, or `photo` for a photo of the work. A `name` is a plain file name: no path, no control characters, no invisible or direction-changing characters (with those a name can read as something it is not), no space at either end.

**Photos of the work.** Every result carries at least 3 photos of the experiment in progress, taken from different angles, whatever the protocol asks for (`MIN_PHOTOS`). They are file entries with `answers` set to `photo` (`PHOTO_FILE_ID`); no protocol may give a result file that `id`. A photo is a JPEG, PNG or WebP picture, and the photos of one result are different files. `checkResultAgainstProtocol()` reports a result with fewer as a problem, and the customer may reject it on that ground, or when the photos do not show the work behind the result. The rule is not in the document schema: results handed in before it stay valid documents.

**Pictures are listed without their metadata.** A JPEG, PNG or WebP file — a photo of the work, any other result file, an attachment of a protocol — is listed by the SHA-256 of its bytes with the metadata taken out, by `withoutMetadata()` in `packages/protocol`. It tells a picture by its first bytes, not by the media type a document gives. It only drops parts of the file and never decodes the picture, so the same file gives the same bytes in every program, and cleaned bytes come out of a second cleaning unchanged.

| Format | Kept | Dropped |
|---|---|---|
| JPEG | frame, scan, Huffman, quantization, restart and arithmetic-coding parts; the Adobe `APP14` colour note; the Exif orientation, rewritten as an Exif part with that one entry | every other `APPn` part (Exif, XMP, IPTC, ICC profiles, maker data, thumbnails, multi-picture data), comments, everything after the end marker |
| PNG | `IHDR`, `PLTE`, `IDAT`, `IEND`, `tRNS`, `cHRM`, `gAMA`, `sBIT`, `sRGB`, `cICP`, the animation chunks `acTL`, `fcTL`, `fdAT`; the Exif orientation, rewritten as an `eXIf` chunk with that one entry right after `IHDR` | every other ancillary chunk (text, `eXIf`, `tIME`, `iCCP`, …), everything after `IEND` |
| WebP | `VP8 `, `VP8L`, `ALPH`, `ANIM`, `ANMF`, and `VP8X` with its ICC, Exif and XMP flags cleared (browsers do not turn a WebP by its Exif, so no orientation is kept) | `EXIF`, `XMP `, `ICCP` and any other chunk, everything after the end the RIFF header gives |

A picture that cannot be read this way — cut short, holding no picture, or with a JPEG part or a critical PNG chunk of an unknown kind — is refused. A server cleans every picture it receives, from an upload or from another server, and keeps it only if the cleaned bytes hash to the address they were sent to. A client cleans a picture before hashing it, so the metadata never leaves the person's machine; a picture sent with its metadata still in is taken too, and stored without it.

The manifest names its task and its executor key. This is what makes copying pointless: an executor who records someone else's result hash for their own slot points at a manifest under another key, and every server reports that slot as invalid.

**Rejection note** — `taskId`, `executor`, `resultHash`, `reason`.

**Flag note** — `taskId`, `reason` (a flag reason id), `text`.

## What a server stores and shows

A server stores nothing on request. It takes a document only if a contract already points at its hash, and a file only if a stored document lists it. So the order is always: record the hash on chain, then upload.

It checks the bytes before storing them. Bytes that are not a valid document are remembered as invalid for that hash for good, because no other bytes can ever have it.

**A pointer counts only if the document fits it.** Anyone can make the chain point at any hash: record it as the result of a slot of their own, as the note of a flag, as an attachment of a protocol. So for each place that points at a document the server asks whether the document belongs there. A protocol document must have the category of its task. A result manifest must name the task and the executor of the slot. A rejection note must be about that slot and that result. A flag note must be about that task and give the flag's reason. A document is given out only through a place it fits, and listing its hash elsewhere as a file opens nothing.

A server gives out:

- a protocol document, a rejection note and their files when the task is listed on that server;
- a result manifest and its files when the task is listed and its results are no longer sealed. The server counts time for this only up to its last look at the chain: a slot claimed since then would not show in its copy;
- a flag note always.

A file that the protocol of a task taken down on that server lists, or a result the task had when it was taken down, is given out only for tasks its operator approved, whatever other document lists it. A result that server learns of after the takedown covers nothing (for a flag of a server it trusts, after the look at the chain that brought the flag): anyone can take a free place of a task taken down and list another task's files there.

A server looks for what it lacks on the other servers of the registry, with `GET {url}api/blobs/{hash}`, and puts what comes back through the same checks as an upload. Anyone can add as many servers as they pay fees for, and any of them can hang, so the reference server asks the servers it trusts first, then 24 others picked at random each round; it asks four at a time for one hash, cuts off one that stays silent for 15 seconds, and gives each hash two minutes in a round. The hashes due longest, the ones never asked for first, go first.

## Listing

Nothing on chain enforces the list of accepted work. Each server decides what it shows, and its operator answers for it. The reference server gives every task a verdict:

- `pending` — it has no protocol document for the task yet;
- `held` — waiting for the operator;
- `listed` — shown;
- `unlisted` — refused, with a reason: an unknown category, an invalid document, a category that does not match the document, a flag from a trusted server, or the operator's decision.

The operator chooses how tasks get from `pending` to `listed` (`EFFECTORS_LISTING`): `review` holds every task for the operator, `screen` holds only tasks picked out by a word list, `open` lists every valid task at once.

A takedown, by the operator or by a flag of a server it trusts, covers what the task showed and not only the task: a task with the same protocol, or whose protocol lists a file of the task taken down (of its protocol, or of the results it had when it was taken down), is held for the operator whatever the listing mode, until the operator approves it. Held and not refused, because anyone can list someone else's file. The operator is told which other tasks a takedown reaches: in the answer to `hide`, and in the server's log when the flag of a trusted server brings it, or a document of the task taken down arrives after the takedown and covers more. The log also names every shown task that comes to wait for the operator, as at the first start of a build that judges otherwise, and at a start what the tasks taken down since the last run reach. Restoring the task or withdrawing the flag frees what it covered.

## Fees

Every call costs a fee in ETH, and customers and executors are not expected to hold ETH. The user signs the action, and a server sends the call and pays.

The reference server sends a call only if:

- it is a call to one of its escrow's functions for users;
- it carries a signature. An unsigned call counts as the sender's own, and the sender is the server, so an unsigned call would let anyone act as the server's key;
- the key that signed it is not the server's own, and is a plain key with no code, when the call comes in and again when its turn comes. A contract wallet decides in its own code whether a signature is good, and that code can burn any amount of gas or answer differently on chain than when the call was tried; it sends its own calls;
- trying it succeeds, within 400,000 gas. A call the contract would refuse costs the server nothing and comes back with the contract's reason.

It sends each call once, one call at a time per client, and limits how often it sends for one client. A call that did not go out, because the server could not read the chain or its wallets were busy, can be sent again: signing again would give the same bytes. A call that was sent and not confirmed in two minutes is answered with `504` and is not sent again.

## HTTP API of the reference server

All answers are JSON, except blobs. Errors are `{ "error": "…" }` with a fitting status.

| Request | What it does |
|---|---|
| `GET /api/config` | The network (`local`, `base-sepolia`, `base`), the market as a signer needs it (chain id, escrow, registry, and the token with its EIP-712 name and version), the server key, the server's clock (`time`, seconds since the Unix epoch), the ETH the server can pay fees with, limits (`documentBytes`, `fileBytes`, `documentFilesBytes`), categories and flag reasons. |
| `GET /api/health` | `200` while the server follows the chain and its wallets can pay for at least 100 more calls at the gas cap, `503` otherwise: `{ ok, problems, chainReadSecondsAgo, chainBlockSecondsAgo, walletCalls, callsWaiting, heldTasks, payoutsKept }`, the problems in words. For a monitor. |
| `GET /api/tasks` | Listed tasks, newest first. Query: `category` (code), `phase=open` (only tasks with a slot to claim), `limit`, `before` (the `next` value of the previous page). With `customer` (a customer key) it returns that customer's tasks whatever their verdict; `verdict` narrows them down. |
| `GET /api/tasks/{id}` | One task: the chain record, the verdict, the protocol document, slots with result manifests and rejection notes, flags. Each document comes with a state: `public`, `sealed`, `hidden`, `missing`, `invalid` or `none`. |
| `GET /api/keys/{key}` | What the contract records about a key (an address) as an executor (claimed, submitted, rejected, paid) and as a customer (tasks, results, rejected). `asExecutor.paid` is the number a task's `minPaid` is checked against. |
| `GET /api/keys/{key}/slots` | The slots a key holds as an executor, each with its task, newest task first, at most 200; `more` is true when the key holds more than that. |
| `GET /api/servers` | `{ servers, total }`: this server and the servers it trusts, then up to 24 others picked at random each time it reads the chain, of those whose entry is an http(s) address, each address in its normal form; anything else written into the registry is left out. `total` is how many entries the registry holds. Anyone can add as many entries as they pay fees for, so the list never holds them all. |
| `GET /api/blobs/{hash}` | The bytes of a document or file, as a download. `403` while a result is sealed, `404` for anything the server does not show. |
| `PUT /api/blobs/{hash}` | Uploads the bytes for a hash. `201` stored, `200` already there, `404` nothing points at the hash, `400` wrong bytes, `422` not a valid document, `413` too large, `403` the server does not store files for that document, `507` the server is short of the disk space it keeps free and takes in nothing new for now. |
| `POST /api/documents/check` | Checks a document without storing it: `{ ok, hash, schema }` or `{ ok: false, problems }`. |
| `POST /api/relay` | Body `{ "data": "0x…" }`: a call to the escrow that carries the user's signature. The server tries it, sends it, pays the fee and answers `{ "txHash" }` once the chain has applied it. `422` when it does not send that call or the contract refuses it (the message gives the contract's reason), `409` for a call it was sent before, `413` for one larger than its limit, `429` over the rate limit or while another call of the same client is on its way, `502` when the call could not be sent, `503` when too many are waiting or the server has sent as many calls as it pays for in an hour, `504` when it was sent and not yet confirmed. |
| `POST /api/payouts` | Body `{ "data": "0x…" }`: a `collectPayout` call signed by the executor, for a result handed in. The server keeps it, one for each slot (a later one replaces the one before), and sends it once the task is closed or its review deadline has passed, unless the result was rejected, paying the fee like a relayed call. Nothing goes on the chain now; the recipient is not shown before it is paid. `{ "arranged": true }`, or `422` for any other call or a signature that is not the named key's, `404` when the server sees no slot of the key in the task, `409` when the slot has no result handed in, or is rejected or paid. `GET /api/tasks/{id}` and `GET /api/keys/{key}/slots` give `payoutArranged` for each slot. |
| `POST /api/faucet` | Local network only. Body `{ "address" }`: mints 100 test USDC for it. |

Operator endpoints need `Authorization: Bearer <EFFECTORS_OPERATOR_TOKEN>`:

| Request | What it does |
|---|---|
| `GET /api/operator/tasks` | Like `/api/tasks`, for every verdict; `verdict=held` is the review queue. |
| `GET /api/operator/tasks/{id}` | One task with every document the server has, shown or not. |
| `POST /api/operator/tasks/{id}/approve` | Lists a held task. |
| `POST /api/operator/purge` | Deletes the files no document of a shown or held task lists, those of tasks taken down among them, and answers `{ files, bytes }`. |
| `POST /api/operator/tasks/{id}/hide` | Body `{ "reason", "text"?, "publish"? }`. Takes the task down and, unless `publish` is false, flags it in the registry. Answers with the task, `published`, and `sharing`: the other tasks the takedown now reaches, by the same protocol or a file one of their documents lists. |
| `POST /api/operator/tasks/{id}/restore` | Withdraws the decision and this server's flag. |
| `GET /api/operator/address` | `{ "address", "countedAs" }`: where the server sees this request coming from, and what its rate limits count it as: the IPv4 address, or the /64 network of an IPv6 address. |
