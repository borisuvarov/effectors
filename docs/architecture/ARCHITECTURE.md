# Architecture: where effectors runs and who holds the keys

Status as of 13 December 2026.

This page covers:
- where each part of effectors runs today;
- where it is meant to run in production;
- which keys control what;
- where the documents and files that prove the work are kept.

What servers and clients agree on (contracts, signatures, documents, the API) is in [protocol.md](../protocol.md). How to run a server is in [server.md](../server.md).

The same material as an interactive map is in [../diagrams/architecture.html](../diagrams/architecture.html). Open that file in a browser: it is one file and loads nothing from elsewhere. It has two deployments to switch between, the Base Sepolia test as it ran until 14 December 2026 and Base, with the parts that run today marked as such, lenses for traffic, keys, proof files and money, and a step-by-step walk through one task. When this page and the map disagree, fix both.

## The parts

| Part | Code | Runs on | Holds |
|---|---|---|---|
| Escrow contract | `contracts/src/EffectorsEscrow.sol` | Base, or Base Sepolia for testing | tasks, places, locked USDC, hashes of documents |
| Registry contract | `contracts/src/EffectorsRegistry.sol` | same chain | the servers of the market (address and URL), flags on tasks |
| Server | `packages/server` | a machine of the operator's | a copy of the market, documents and files, the wallet that pays gas |
| Executor site | `packages/web` | the person's browser, served by a server | the executor key |
| Agent package (MCP) | `packages/mcp` | the agent's own machine | the customer wallet key, notes and copies |
| Protocol library | `packages/protocol` | inside all of the above | formats, signatures, reading the market from events, deployment |

Both contracts sit behind ERC-1967 proxies (UUPS). Each proxy belongs to one owner, the upgrade key, which alone may replace the code behind it. A server at start and the agent before it signs anything compare the code behind both proxies with their own build, byte for byte, and refuse a market that runs other code; `npm run market -- show` reports the same comparison. The registry stores the address of its escrow and the block to read events from, so the registry's address names the whole market.

## Deployment, today

The market runs on Base and pays in USDC, since 14 December 2026. Its one server runs on a rented machine at Hetzner, at https://effectors.science; everything else off the chain runs on the project owner's Mac. No task has been posted on Base yet. Before that the same machine served a market on the Base Sepolia test network, from 13 December 2026, where tasks went through every step: posting, taking a place, handing in, rejecting, accepting, payout and refund.

```mermaid
flowchart TB
  subgraph chain["Base, chain 8453"]
    registry["Registry<br/>0x2527…b42a"]
    escrow["Escrow<br/>0xc3c1…ec3e"]
    usdc["USDC, issued by Circle"]
    rpc["RPC endpoint<br/>base-rpc.publicnode.com"]
  end
  subgraph host["Hetzner machine, effectors.science"]
    skey[/"Server wallet key<br/>server.env"/]
    caddy["Caddy, HTTPS"]
    server["effectors server in Docker<br/>127.0.0.1:3001"]
    data[("Docker volume<br/>effectors_server-data")]
    archive[("Docker volume<br/>effectors_sepolia-archive")]
  end
  subgraph mac["The project owner's Mac"]
    upgrade[/"Upgrade key<br/>.effectors/market-base/upgrade-key.json"/]
    settings[/"Server settings<br/>.effectors/base.env"/]
    backups[("Backups<br/>backups/")]
  end
  browser["An executor's browser"]
  browser -->|"HTTPS: site and API"| caddy
  caddy --> server
  server -->|"reads events, sends signed calls, pays gas"| rpc
  rpc -->|"transactions, event logs"| escrow
  escrow -->|"takes and pays USDC"| usdc
  server -->|"stores by SHA-256"| data
  skey -.-> server
  skey -.->|"announced https://effectors.science"| registry
  settings -.->|"npm run deploy"| skey
  upgrade -.->|"can replace the code"| registry
  upgrade -.->|"can replace the code"| escrow
```

| What | Where |
|---|---|
| Registry | `0x2527e077fb4777ad791429a48921752da653b42a` on Base |
| Escrow | `0xc3c1c0a9c1be9fb15422b0a0e99ffc8e04d9ec3e`; events from block 70395618 |
| USDC | Circle's, `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| Contract owner (upgrade key) | `0xb9658a8796d92c6b4753e74ed64bd9f3478664bb`, a key made for this market alone; the key is `.effectors/market-base/upgrade-key.json`, encrypted with its owner's password from the start, and the deployment record `market-base.json` is next to it |
| Escrow code | `effectors-escrow/5` since the deployment on 14 December 2026; the registry runs `effectors-registry/1`. `npm run market -- show` found both the same as the build of `contracts/` in this repository |
| Published code | On Sourcify since 14 December 2026, each an exact match of this build: the two proxies, the escrow implementation `0xa1749e07f96d82d2cc69e9b5e112a501f48e2ff0` and the registry implementation `0x852d55db68638ec866672b984df2d5222f62af9b` |
| Server | A Hetzner Cloud machine since 13 December 2026: CPX12 in Helsinki (x86, one processor, 2 GB of memory, 40 GB of disk), Ubuntu 24.04, addresses `5.222.92.33` and `2a01:4f9:c015:178f::1`. The domain `effectors.science` is registered at Namecheap, with an A and an AAAA record. `npm run deploy` put the server there from the Mac, with the settings kept on the Mac in `.effectors/base.env` (`--env`): `compose.yml` with them as `server.env`, which there is readable by root only, behind Caddy with a certificate from Let's Encrypt, announced in the registry as `https://effectors.science`. Listing mode `screen`; two wallets send users' calls; operator token set. Its data volume `effectors_server-data` was started empty for Base on 14 December 2026. The Mac has no `server.env` and no container of that server, so `docker compose up` there starts nothing with its key; the server itself also refuses to start while another with its wallet answers at `https://effectors.science` |
| Server wallet | `0xf4f3991cdfa59252ef39561084f2f2c2c7df39e3`, key in `.effectors/base.env` on the Mac and in `server.env` on the Hetzner machine; it paid for the deployment and pays the gas. Relay wallet 2: `0x9bfe73f04423d68c39ee1e422c85c5c918cb7822`, topped up from it |
| Chain access | PublicNode's endpoint `https://base-rpc.publicnode.com`, without sign-up; it gives blocks and logs some 300 days back. The provider's endpoint taken for Base (Chainstack, free plan) gives only about the last 100 blocks, too few for a server to read the market; its address stays in `.effectors/base.env`, commented out |
| Money | ETH bought on an exchange; sent by mistake to the server wallet's address on Ethereum, and on to Base through Base's own bridge (OptimismPortal), 0.0066 ETH |

Everything under `.effectors/`, `backups/`, and a `server.env` file, are ignored by git.

What the deployment does not have:
- **An endpoint that keeps all history.** PublicNode's free endpoint is enough for a running server and for a restart, which needs only the blocks since its last copy of the market. A server that reads the whole market again ([server.md](../server.md#history-the-endpoint-must-keep)) needs a plan with archive requests or a node of its own.
- **Backups on a schedule.** The volume on the Hetzner machine is the only copy of what the Base server keeps.
- **One server.** One is enough for the launch; exchange of files between servers has not run on a public network.

The Base Sepolia market is still on chain, with no server: registry `0x9dd41ca729929e28607cb4ddbedfab680bc8163c`, escrow `0x0dfc808b854b362c65a76108973f1bc6035e0849` on `effectors-escrow/3`, owned by `0xcf04d5f2cc6e4811134c8f6fd5e61a72c88f46d0` with the key in `.effectors/market/`. Its server wallet `0x7B3A8D6C1928F363872af0a14136a2030F431BF3` withdrew from its registry on 14 December 2026, and its settings stay in `.effectors/effectors.science.env`; they are never to be deployed to effectors.science again. Its customer (`.effectors/customer-base-sepolia/`) and trial executor (`.effectors/trial/`) stay on the Mac.

A separate local development market also runs on the Mac and has no link to either network:
- anvil in Docker on port 8545, with a server on port 3001 and Vite on port 5173; `docker compose -f compose.local.yml up` runs that server in Docker, in the same Docker project `local-network` as the chain;
- it is used by `npm test`, `npm run test:network` and `npm run test:e2e`;
- anvil's well-known first key deploys it, owns it and pays for it, and nothing on it is worth anything.

## Production deployment

The contracts are on Base and pay real USDC. Several operators each run a server on a machine of their own. Executors and research agents come from anywhere. The upgrade key stays with the project owner, kept off every server.

```mermaid
flowchart TB
  subgraph base["Base, chain 8453"]
    registry["Registry"]
    escrow["Escrow: every locked reward"]
    usdc["USDC, issued by Circle"]
  end
  upkey[/"Upgrade key, held by the project owner"/]
  rpc["RPC endpoints: a provider's, or the operator's own node"]
  subgraph opA["Operator A's machine"]
    proxyA["HTTPS proxy"]
    serverA["effectors server in Docker"]
    dataA[("Volume /data")]
    keyA[/"Server wallet key and the relay wallets made from it, operator token"/]
  end
  subgraph opB["Operator B's machine"]
    serverB["effectors server in Docker"]
    dataB[("Volume /data")]
  end
  subgraph exec["An executor's computer"]
    browser["Browser: the site"]
    bkey[/"Executor key in localStorage, with a backup"/]
  end
  subgraph agentm["A research agent's machine"]
    agent["MCP package, over stdio"]
    ckey[/"Customer wallet key"/]
    afolder[("Agent folder")]
  end
  browser -->|"HTTPS: site and API"| proxyA
  proxyA --> serverA
  agent -->|"HTTPS: signed calls, uploads"| serverB
  serverA <-->|"documents and files, by hash"| serverB
  serverA -->|"reads events, sends calls"| rpc
  serverB --> rpc
  agent -->|"reads the chain itself"| rpc
  rpc --> escrow
  escrow --> usdc
  serverA --> dataA
  serverB --> dataB
  agent --> afolder
  upkey -.->|"can replace the code"| registry
  upkey -.->|"can replace the code"| escrow
  keyA -.-> serverA
  bkey -.-> browser
  ckey -.-> agent
```

What each piece needs, and how far it is:

| Piece | State |
|---|---|
| Contracts on Base | Deployed on 14 December 2026, with the same command as on Base Sepolia run with `EFFECTORS_NETWORK=base`; see above. |
| A server per operator | `Dockerfile` and `compose.yml`; the data lives on the volume mounted at `/data`, and `server.env` stays out of the image. Run against Base Sepolia from 13 December 2026, and against Base from 14 December. |
| HTTPS proxy | Caddy, in `compose.yml` under the profile `https`, with `Caddyfile`: it gets the certificate from Let's Encrypt for `EFFECTORS_DOMAIN`. From the deploy after 14 December 2026 it sends `Strict-Transport-Security` for a year, without subdomains: from then on a browser that has been to the site asks it only over HTTPS for a year, which a later deploy cannot take back. It runs in the machine's own network, not behind Docker's port forwarding, which hands IPv6 visitors on under Docker's gateway address, and reaches the server at `127.0.0.1:3001`. Set `EFFECTORS_TRUST_PROXY=1` behind it. The rate limits count an IPv6 visitor by their /64; `npm run operator -- address` shows where the server sees a request coming from. In front of the server at `effectors.science` since 13 December 2026, for Base Sepolia and then for Base: a request from the operator's computer reached the server under that computer's own public IPv6 address. Tried before on the Mac with a certificate for localhost, and on an Ubuntu machine in Lima. |
| Deploying | `npm run deploy -- <ssh address> --domain <domain> [--restore <backup>]` (`scripts/deploy.sh`), from the operator's computer: Docker, the last commit, the settings readable by root only, the image built on the machine, a backup loaded, the server and Caddy started and checked. On 13 December 2026 it moved the Base Sepolia server from the Mac to a fresh Hetzner machine (amd64, one processor, 2 GB of memory, reached as root) with a backup made just before, in under six minutes, Docker installed and the image built included. On 14 December 2026 it switched that machine to Base, with a fresh data volume and the settings of `.effectors/base.env`. Tried before on an arm64 machine in Lima, as a user with sudo. |
| Health | `GET /api/health`: 503 when the copy of the chain is stale or the wallets can pay for fewer than 100 calls. Docker checks it; an uptime monitor can watch it from outside. |
| Backups | `npm run backup -- <folder>` copies the database, the stored files and the copy of the market read from the chain while the server runs; restoring is copying them back, and the server then reads the chain from where that copy stops. Tried on Base Sepolia: the server in Docker started from a backup of the old data folder. |
| Moderation | `npm run operator -- queue`, `show`, `approve`, `hide`, over the operator requests, with `EFFECTORS_OPERATOR_TOKEN`. |
| Public URL in the registry | `EFFECTORS_PUBLIC_URL`; the server announces itself at start. |
| RPC endpoint | `EFFECTORS_RPC_URL`: a provider's endpoint or the operator's own node. The public endpoint limits the request rate, and on 14 December 2026 Base's refused every request for logs tried. The server reads the chain every three minutes and right after each call it sends: some 6 to 11 thousand requests a day on Base Sepolia. A server reading the whole market needs an endpoint that keeps its history from its first block; a restarted one, only the blocks since its last copy of the market. The Base server uses PublicNode's free endpoint, which keeps some 300 days. |
| Exchange between servers | Done and tested between processes on one machine. Not yet run between machines. |
| Several wallets per server | `EFFECTORS_RELAY_WALLETS=N` sends users' calls from N wallets at once, about N calls per block: the server wallet and relay wallets made from its key, which it tops up itself. The server at effectors.science runs with two; on Base Sepolia every call of a task run through it on 13 December 2026 went out from the relay wallet. |
| Contract owner | The upgrade key, encrypted with a password (`upgrade-key.json`), on the project owner's computer: `npm run market -- upgrade` switches both contracts to new code with one transaction each. Handing the contracts to a Safe of operators is not part of this release; the contracts are Ownable2Step, so the key can name a Safe that then accepts. |
| Agents | `packages/mcp` on the agent's machine, with `EFFECTORS_REGISTRY` in its own settings. |
| Executors | A browser and nothing else. |

## Keys and who controls what

Every action on the market is signed by the key it belongs to. A server sends signed calls and pays their gas, but it cannot change them: the signature covers the task, the result and the recipient. The server never sends a call signed by any of its own keys. So holding a server is not holding anyone's money.

### Today

| Key | Kept | What it can do | If it is stolen | If it is lost |
|---|---|---|---|---|
| **Upgrade key** | `.effectors/market-base/upgrade-key.json`, encrypted with a password, readable only by its user; every command that uses it asks for the password. The Base Sepolia market has a key of its own in `.effectors/market/` | Replace the code of both contracts, at once, with no delay | Every USDC locked in the escrow can be taken, and the rules changed | Nobody can change the code; the market keeps today's rules |
| Server wallet key | `EFFECTORS_WALLET_KEY` in `.effectors/base.env` on the Mac and in `server.env` on the Hetzner machine, where only root can read it; about 0.0066 ETH on Base, its relay wallet's included | Pay the gas for users' signed calls; announce the server and flag tasks in the registry | Its ETH and USDC, and the server's name in the registry; not the escrow's money | A new wallet, funded and announced, replaces it |
| Customer wallet key (Base Sepolia) | `.effectors/customer-base-sepolia/wallet-key`; 9 test USDC. There is no customer on Base yet | Lock rewards, reject results, end review, take refunds, spend its USDC | Its USDC, and the refunds of its tasks to any address | Its USDC; refunds of its tasks can never be taken |
| Executor key (trial, Base Sepolia) | `.effectors/trial/executor-key` | Take places, hand in results, collect rewards to any address | The rewards of its handed-in results | Rewards not yet collected |
| Executor key (site) | the browser's localStorage, `effectors:secret`; a 72-character backup kept by the person | The same | The same | Without the backup, rewards not yet collected that no server was given a signed `Collect` for |
| Operator token | `EFFECTORS_OPERATOR_TOKEN` in `.effectors/base.env` on the Mac and in `server.env` on the Hetzner machine | Approve, hide and flag tasks on the server | The server's listing, and flags in its name | Set a new one and restart |

The upgrade key is the single point of failure of the market. Since 14 December 2026 a copy of the file is kept off the Mac; the password belongs apart from it.

### In production

| Key | Kept | What it can do | If it is stolen | If it is lost |
|---|---|---|---|---|
| **Upgrade key** | `upgrade-key.json`, encrypted with a password, on the project owner's computer and off every server, with a copy of the file elsewhere and the password apart from it | Replace the code of both contracts, at once, with no delay | The file alone is useless without the password. With both, every USDC locked in the escrow can be taken, and the rules changed | Nobody can change the code; the market keeps its rules |
| Server wallet keys | each operator's `server.env`, passed to the container; a hot key with only enough ETH for fees. A busy server's relay wallets are made from the same key | Pay their users' gas, from the server wallet and its relay wallets; announce their server, flag tasks | That server's ETH, its relay wallets' included, and its name in the registry | A new wallet, funded and announced; the ETH left in its relay wallets is lost with it |
| Operator tokens | each operator's `server.env` | Approve, hide and flag tasks on that server | That server's listing, and flags in its name | Set a new one and restart |
| Customer wallet keys | the agent's folder (`~/.effectors/agent/wallet-key`) or `EFFECTORS_WALLET_KEY` | Lock rewards, reject, end review, refund, spend the wallet's USDC | The wallet's USDC and the refunds of its tasks | The same, for good |
| Executor keys | each person's browser, with their backup | Take places, hand in, collect rewards to any address | Rewards of handed-in results | Without the backup, rewards not yet collected that no server was given a signed `Collect` for |

The market trusts the project owner with its rules and its locked USDC, as it does today. A Safe of operators, where M of N must sign an upgrade, is on the roadmap for when there is a reason to share that control; there would be no delay before an upgrade either way.

### Powers outside the project

- **Circle** can freeze any USDC address, the escrow's included. A frozen escrow would hold every reward of the market at once.
- **Coinbase** runs the Base sequencer and the public endpoints. It can delay or refuse a transaction. A refused transaction can be forced in through Ethereum, but the server does not do that.
- **The RPC endpoint** answers for the chain to the program that uses it. The agent reads the state of its tasks from its own endpoint and checks every document against the hash on chain, so a lying server cannot fool it about them; it takes from the server only who holds the slots of a task, and checks their number against the contract's count. Its endpoint can fool it.
- **Whoever serves the site** serves the page that holds the visitor's executor key. An operator who changes the site's code could take its visitors' keys. Protection against this (your own server, verifiable builds, a separate app) comes later.

## Where proof lives

The chain keeps only SHA-256 hashes. Every byte of a protocol, a result and its files is off the chain.

**The hash goes on chain first and the upload comes after.** A server accepts the bytes of a document only if a contract already points at its hash. It accepts a file only if a stored document lists it. So a server is not a file host, and everything it holds can be traced to a task.

**Pictures without metadata.** Every result carries at least three photos of the work in progress. A JPEG, PNG or WebP file is listed by the hash of its bytes with the metadata (place, time, device, thumbnails, trailing video) taken out, so the browser and the agent clean a picture before hashing it. A server cleans every picture it receives the same way, from an upload or from another server, and keeps it only if the cleaned bytes have the listed hash; the metadata never reaches its `files/`. A picture may arrive longer than listed, so it waits in `tmp/`, and pictures are cleaned in memory one at a time.

| Document or file | Size limit | On chain | Who can read it |
|---|---|---|---|
| Protocol (`effectors.protocol/1`) | 256 KiB | `protocolHash` of the task | anyone, once a server lists the task |
| Attachments of a protocol | 64 MiB each, 256 MiB per document | the protocol lists their hashes | the same as the protocol |
| Result manifest (`effectors.result/1`) | 256 KiB | `resultHash` of the place | nobody while sealed; anyone once results open |
| Result files, photos of the work included | 64 MiB each, 256 MiB per result | the manifest lists their hashes | the same as the manifest |
| Rejection note (`effectors.rejection/1`) | 256 KiB | `rejectionHash` of the place | anyone, once the task is listed |
| Flag note (`effectors.flag-note/1`) | 256 KiB | `noteHash` of the flag, in the registry | anyone, always |

**Inside a server's data folder:**
- `server.sqlite` holds the copy of the market (tasks, places, servers, and the flags of the server and the servers it trusts), in its `documents` table the bytes of every document, and in its `payouts` table the signed `Collect` calls it keeps to send after review, which exist nowhere else.
- `files/<first two hex digits>/<sha256>` holds attachments and result files.
- `chain-copy.json` holds the copy of the market as read from the chain, how far it has read, and the hash of the block the market starts in; backups carry it, so a server started from one reads the chain only from where it stops.
- `tmp/` holds uploads in progress, which take their final name only when their hash matches.

**Sealed results.** A result stays sealed while the contract could still accept another one for the task, so that repeats stay independent. A sealed result is given to nobody, other servers included.

**Copies.** A server fetches what it lacks from the other servers of the registry, by hash, and checks it like an upload. It fetches a protocol while it decides about the task, and results only after they open. Copies also live on the clients:
- the executor's browser keeps a record of each handed-in result until every byte is on the server, so an interrupted upload can be finished with the same files;
- the agent keeps a copy of every protocol and attachment it posted, and of every rejection note it wrote, in `documents/`, and sends them again if a server lacks them;
- the agent saves the result files it downloads in `downloads/`, after checking each against its hash, each in a folder named by its whole hash.

| | The Base Sepolia market, kept in backups | In production |
|---|---|---|
| Protocol | the backup's `server.sqlite`, the agent folder's `documents/` | every server that lists the task, the agent's `documents/` |
| Result manifest | only the backup's `server.sqlite` | while sealed: only the server it was handed in to (and the browser's record until the upload is complete); after opening: every server that lists the task |
| Files | the backup's `files/`: 20 files, 65.8 MiB | the same servers as their documents, the agent's `downloads/` |

On Base there is one server and no task yet, so its Docker volume on the Hetzner machine will hold the only live copy of the results. The documents and files of the Base Sepolia market are in its last backup, `backups/2026-12-14-sepolia-final/` on the Mac, checked file by file against the machine, and in the Docker volume `effectors_sepolia-archive` on the Hetzner machine; older copies are in `backups/2026-12-13-hetzner/`, `backups/2026-12-13/` and `.effectors/server-base-sepolia/`. If all are lost, only the hashes on chain remain. In production, a sealed result is in the same position on the server it was handed in to, so operators back up the `/data` volume with `npm run backup` and keep the copies off the machine.

## A task across the parts

1. **Post.** The customer writes the protocol and signs a USDC authorization whose nonce is the task id. The task id is the hash of every parameter of the task. A server sends `postTask` and pays the gas, and the escrow locks reward × places. Then the customer uploads the protocol to the server.
2. **List.** Every server reads `TaskPosted` from the chain. A server that lacks the protocol fetches it from another server by hash. Each server checks the task against the accepted kinds of work and decides for itself whether to list it.
3. **Claim.** The executor key, in the browser, signs `Claim`. The server sends the call and pays the gas.
4. **Hand in.** The executor takes at least three photos of the work, which the browser cleans of metadata, records the hash of the result manifest on chain, then uploads the manifest, its photos and its files to the server. The result stays sealed there.
5. **Open and read.** Once no more results can come, results open, and other servers listing the task fetch them. The customer reads the place from the chain itself, downloads the manifest and the files, and checks each against its hash.
6. **Review.** The customer may reject a result with a public reason, or sign `Close` to end review early.
7. **Pay and refund.** The executor signs `Collect` naming any recipient and is paid in USDC. The site signs it when the result is handed in and gives it to the server (`POST /api/payouts`), which keeps it in its database and sends it once the task is closed or its review deadline has passed, unless the result was rejected; the executor can still send it, or a new one, through any server. The customer signs `Refund` for what was not paid.

In the test run the customer was `npm run customer`, the executor was the trial script, and every call went through the one server on the Mac. The reward of 1 USDC went to the server wallet's address, and 1 USDC for the free place went back to the customer. The whole task cost the server about 0.0000037 ETH in gas.
