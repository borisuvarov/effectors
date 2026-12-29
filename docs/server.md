# Running a server

A server serves the site and the API, keeps the documents and files of tasks, and sends its users' signed calls to the chain, paying their fees. Anyone can run one for an existing market, or start a market of their own. The short path is on the site, under Docs, Running a server; this page has every step and every setting.

On the local network this path is tested from end to end (`npm run test:network`): a new wallet receives ETH, deploys a market and checks it, and two servers running as separate processes serve it together. On Base Sepolia it has been walked with one server, run first as a process and then in Docker behind the HTTPS proxy, and moved with `npm run deploy` to a fresh Ubuntu machine with its backup; the market's contracts were upgraded with the upgrade key, after a rehearsal on a local copy of Base Sepolia (`anvil --fork-url`). On Base, on 14 December 2026, a market was deployed with a new upgrade key, and `npm run deploy` switched the same machine to it.

## Before you start

You need a computer with Node.js 26, git and ssh (see [development.md](development.md) for the rest of what to install), and for a public server a Linux machine you reach over SSH.

`EFFECTORS_NETWORK` picks the network: `base-sepolia` (the Base test network) or `base`. By default the public endpoints https://sepolia.base.org and https://mainnet.base.org are used. They limit the request rate, so a server that many people use needs an endpoint from a provider or its own node: `EFFECTORS_RPC_URL`. On 14 December 2026 https://mainnet.base.org refused every request for logs tried, and a server reads the market from logs, so on Base set an endpoint; what history it must keep is under [History the endpoint must keep](#history-the-endpoint-must-keep).

It is convenient to keep the settings in `server.env` (the template is `server.env.example`) and load them before a command: `set -a; . ./server.env; set +a`. Every setting is in the table at the end of this page.

## 1. The server wallet

The server pays its users' fees in ETH.

```
npm run wallet -- new        # prints a key and its address; the key is not saved anywhere
```

Put the key in `EFFECTORS_WALLET_KEY` and send ETH to the address. On Base Sepolia, test ETH comes from the faucets listed in the Base documentation. The wallet address is also the server's key in the registry. Anyone can send to it, an AI customer included (the agent's `support_server` tool): ETH for the fees, USDC as a reward for the operator. The site shows it on the docs page This server (`#/docs/this-server`) and the API in `GET /api/config` (`serverKey`).

```
npm run wallet -- show       # address, ETH and USDC
```

One wallet sends one call at a time and waits for it, about one call per block (2 seconds). A busy server sends its users' calls from several wallets at once: `EFFECTORS_RELAY_WALLETS=4` adds three relay wallets made from the same key, so there is still one secret to keep and one address to fund. The server wallet keeps sending the server's own calls and tops the relay wallets up with a little ETH, enough for some fifty calls each. `npm run wallet -- show` lists them with what they hold; `npm run wallet -- collect`, run while the server is stopped, sends their ETH back to the server wallet.

## 2. The market

Only whoever starts a new market needs this step. To join an existing market, its registry address is enough.

```
npm run market -- deploy
```

The command asks for a password, makes the upgrade key, deploys the escrow and registry contracts, each behind an ERC-1967 proxy, and prints the registry address. The market's rewards are in Circle's USDC: `0x036CbD53842c5426634e7929541eC2318f3dCF7e` on Base Sepolia and `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` on Base. Two files stay in the folder `.effectors/market` (or `EFFECTORS_MARKET_DIR`):

- `upgrade-key.json`: the upgrade key, encrypted with the password in the Ethereum keystore format (scrypt and AES-128-CTR; geth and Foundry's `cast wallet` read it too). Its address owns both contracts, and only it can replace the contract code, that is, the rules of the market. Every command that uses it asks for the password in the terminal. Neither the key nor the password can be recovered: keep a copy of the file off the server, and the password apart from it. On the local network the key is a plain file, `upgrade-key`.
- `market-<network>.json`: the contract addresses. If the command stopped halfway, run it again: it continues where it stopped, with the same key and its password.

A new market needs a folder of its own: the command refuses a folder that already holds the upgrade key of another market, so that no key owns two markets.

A market deployed before keys were encrypted has a plain `upgrade-key`. `npm run market -- encrypt-key` writes the encrypted copy next to it, checks that the password opens it, and leaves the plain file for its owner to delete once the encrypted file has a copy elsewhere and the password is written down.

## 3. The server

Put the registry address in `EFFECTORS_REGISTRY` and start the server: `npm run server` or, in Docker, `docker compose up --build -d`. At start the server compares the market's contract code with its own build and refuses to start if they differ.

```
npm run market -- show       # what is deployed at the registry address, whether the code matches, who owns it
```

The Docker image runs with the settings in `server.env`. That file stays out of the image (`.dockerignore`), so an image can be copied to another machine without the wallet key.

## 4. Upgrading the market rules

This step is only for whoever holds the upgrade key. After changing the contracts and building them (`npm run compile`), the key holder moves the market to the new code:

```
npm run market -- upgrade    # puts this build's code behind every contract whose code differs
```

The wallet from `EFFECTORS_WALLET_KEY` deploys the new code, and one transaction from the upgrade key switches to it; the wallet sends that key the ETH for the fee itself. If the command stops between the two, run it again: it keeps the address of the new code in `upgrade-<network>.json` in the market folder and switches to that code, once it has checked it, instead of deploying it again. Tasks, money and key records stay where they are. After an upgrade, servers of the previous build refuse to work with the market at their next start: every operator has to move to the new release.

In the Docker image the same commands run like this: `docker compose run --rm server npm run -s wallet -- show`. For `market -- deploy`, put the market folder on the data volume: `-e EFFECTORS_MARKET_DIR=/data/market`. The upgrade key is better kept off the server altogether: deploy and upgrade from the owner's own computer.

## 5. HTTPS and a public address

Point a domain at the machine and open ports 80 and 443. Put `EFFECTORS_DOMAIN=<the domain>` in a file named `.env` next to `compose.yml`, and in `server.env` set `EFFECTORS_PUBLIC_URL=https://<the domain>` and `EFFECTORS_TRUST_PROXY=1`. Then start the server together with Caddy, which gets and renews the certificate from Let's Encrypt by itself:

```
docker compose --profile https up --build -d
```

At its next start the server announces its address in the registry, so that other servers and agents find it.

Caddy runs in the network of the machine itself rather than behind Docker's port forwarding, which hands IPv6 visitors on under Docker's own address: they would all share one rate limit. This takes Docker on Linux; Docker Desktop has host networking only when it is turned on in its settings. The rate limits count an IPv6 visitor by their /64 network, which one visitor usually holds whole. `npm run operator -- address`, run from another computer with `EFFECTORS_SERVER_URL=https://<the domain>`, says where the server sees that computer's request coming from; it should be that computer's own public address.

## A rented machine, from your own computer

`npm run deploy` does steps 3, 5 and 6 over SSH, as root or as a user who may use sudo without a password:

```
npm run deploy -- root@<machine> --domain <the domain>                 # a new server, or a new build of it
npm run deploy -- root@<machine> --domain <the domain> --restore <backup folder>   # a server moving from another machine
```

A server moves from the machine where it runs in Docker like this, so that nothing it receives after the backup is lost and the wallet key never runs in two servers:

```
docker compose stop server
docker compose run --rm --no-deps server npm run -s backup -- /data/backup
docker compose cp server:/data/backup ./backups/$(date +%F)
npm run deploy -- root@<machine> --domain <the domain> --restore ./backups/<that date>
```

It installs Docker if the machine has none, sends the tree of the last commit (not the working folder, so `.effectors/`, `backups/` and `server.env` stay behind), sends `server.env` readable by root only with `EFFECTORS_TRUST_PROXY` set to match, builds the image on the machine, loads the backup into a server that has no data yet, starts the server and Caddy, waits until it is healthy, and asks it over HTTPS where it sees this computer's request coming from. Run again, it sends the new build and restarts the server on it.

One wallet key runs in one server at a time, or the two would send calls with the same nonces: the command refuses while a container on this computer runs the key it is about to send, and a server will not start while another one with its wallet answers at the address the registry gives for it or at its `EFFECTORS_PUBLIC_URL`. Once a server lives on a rented machine, keep its settings on your computer in a file of their own, given with `--env <file>`, rather than in `server.env`: then `docker compose up` here starts nothing with its key. The rest is in the comment at the top of `scripts/deploy.sh`.

## 6. Watching it

`GET /api/health` answers 200 while the server follows the chain, its wallets can pay for at least 100 more calls and its disk has the room it keeps free, and 503 with the problems in words otherwise. A server that reads the chain but falls behind it answers 503 too: `chainBlockSecondsAgo` is the age of the last block it has read. It also says how many tasks wait for the operator. Docker checks it every half a minute (`docker compose ps` shows `healthy`).

To be written to when something goes wrong, point an uptime monitor at it from outside; the free plan of [UptimeRobot](https://uptimerobot.com) is enough. Two monitors:

- an HTTP(s) monitor on `https://<the domain>/api/health`. It is down on any answer other than 2xx, so it reports what the health reports, and also a machine, network, domain, Caddy or certificate that fails, which nothing on the machine could report;
- a keyword monitor on the same address, down when `"heldTasks":0` is not in the answer: tasks wait for your decision.

A deploy restarts the server, which can give one short alert.

## 7. The tasks waiting for you

With `EFFECTORS_OPERATOR_TOKEN` set, `npm run operator` goes through them:

```
docker compose exec server npm run -s operator -- queue            # the tasks waiting for a decision
docker compose exec server npm run -s operator -- show <task>      # one of them with its flags and its whole protocol
docker compose exec server npm run -s operator -- approve <task>   # list it
docker compose exec server npm run -s operator -- hide <task> <reason> [note]   # take it down and flag it
```

`npm run operator` without a command lists the rest: `list`, `hide-here`, `restore`, `reasons`, `purge`, which deletes the files of tasks the server no longer shows (while no other server keeps copies, run `npm run backup` first: a task shown again gets its files back only from an upload or another server that kept them), and `address`, where the server sees the request coming from. Outside Docker it reaches the server at `EFFECTORS_SERVER_URL`, by default `http://127.0.0.1:3001`. The operator requests themselves are described in [protocol.md](protocol.md).

## 8. Backups

The documents and files people uploaded, and the operator's decisions, exist nowhere but on the servers that keep them; until a second server keeps copies, one lost disk loses them. `npm run backup -- <folder>` copies the database, the stored files and the copy of the market read from the chain into a folder while the server runs, and copies only new files when run again:

```
docker compose exec server npm run -s backup -- /data/backup
docker compose cp server:/data/backup ./backups/$(date +%F)
```

To restore, stop the server, delete `server.sqlite-wal` and `server.sqlite-shm` from its data folder if they are there (they belong to the old database, and SQLite would apply them to the restored one), put `server.sqlite`, `chain-copy.json` and `files/` from a backup in (in Docker: `docker compose cp` them into the stopped container and give them to the `node` user), and start it. The server reads the chain from where that copy stops. Without the copy, as in a backup made before it was kept, the server reads the market again from the block it starts in.

## History the endpoint must keep

A server reads the whole market, from the block it starts in, in three cases: when it starts with no copy of the market, once after a key is added to `EFFECTORS_TRUSTED_SERVERS`, and when the chain under its copy changes (a reorganization deeper than the blocks it waits for). That needs an endpoint that still gives blocks and logs that old. Free plans of providers keep from minutes to about a year of history; a plan with archive requests, or a node of your own, keeps it all. Otherwise a server needs history only back to the copy of the market it last saved, a few minutes before it stopped at most: after a restart, an outage, or a restore from a backup that holds the copy. The hash of the block the market starts in, part of what tells one market from another, is read with the whole market and kept with the copy.

## Settings

The server is configured with environment variables. On the local network all of them are optional.

| Variable | What it sets | Default |
|---|---|---|
| `EFFECTORS_NETWORK` | Network: `local`, `base-sepolia`, `base` | `local` |
| `EFFECTORS_RPC_URL` | JSON-RPC endpoint of the network | the network's public endpoint; http://127.0.0.1:8545 on the local network |
| `EFFECTORS_REGISTRY` | Address of the registry contract, which defines the market | on the local network the server deploys a market itself |
| `EFFECTORS_WALLET_KEY` | Key of the wallet that pays fees; its address is the server's key in the registry | the first anvil account on the local network |
| `EFFECTORS_PUBLIC_URL` | Address the server announces in the registry | not announced |
| `EFFECTORS_HOST`, `EFFECTORS_PORT` | Where to listen | `127.0.0.1`, `3001` |
| `EFFECTORS_DATA_DIR` | Folder with the database, the files and the copy of the market | `.effectors/server` |
| `EFFECTORS_SITE_DIR` | Folder with the built site, which the server serves next to the API | the site is not served |
| `EFFECTORS_LISTING` | How tasks reach the feed: `review`, every task waits for the operator; `screen`, only tasks the word list picks out wait; `open`, every valid task is listed at once | `screen` |
| `EFFECTORS_OPERATOR_TOKEN` | Token for operator requests, at least 24 characters | operator requests are off |
| `EFFECTORS_TRUSTED_SERVERS` | Comma-separated keys (addresses) of servers whose flags take a task out of the feed. The server keeps no other server's flags, so adding a key makes it read the chain again from the start, once | only the server's own flags |
| `EFFECTORS_TRUST_PROXY` | `1` if the server is behind a proxy that appends the client address to `X-Forwarded-For`; the server takes the last entry | `0` |
| `EFFECTORS_ALLOW_PRIVATE_PEERS` | `1` allows fetching files from servers at private addresses; for development only | `1` on the local network, `0` otherwise |
| `EFFECTORS_FAUCET` | `1` turns on handing out test USDC; local network only | `1` on the local network |
| `EFFECTORS_RELAY_BURST`, `EFFECTORS_RELAY_PER_MINUTE` | How many calls the server sends for one client in a row, and how many per minute after that | `6`, `2` |
| `EFFECTORS_RELAY_WALLETS` | How many wallets send users' calls at once, from 1 to 16: the server wallet and relay wallets made from its key | `1` |
| `EFFECTORS_RELAY_QUEUE` | How many calls may wait for the server's wallets | `20` |
| `EFFECTORS_RELAY_CALLS_PER_HOUR` | How many calls of others the server sends, and pays for, in an hour, from all clients together. Only calls that went out count; past it the server answers 503 until the hour has room | `600` |
| `EFFECTORS_MAX_CALL_BYTES` | Largest call the server sends, in bytes | `4096` |
| `EFFECTORS_MAX_FILE_MIB`, `EFFECTORS_MAX_RESULT_MIB` | Largest file, and largest total size of the files of one document, MiB | `64`, `256` |
| `EFFECTORS_MIN_FREE_MIB` | Disk space left free for the copy of the chain, MiB. Below it the server takes in no document or file, says so in its health, and keeps following the chain. Anyone can post tasks for next to nothing and every server stores their files, so nothing else keeps the disk from filling | `1024` |
| `EFFECTORS_POLL_SECONDS` | How often the server reads new contract events by itself. It also reads them right after each call it sends, and when asked for a task or a file it does not know yet | `180` on Base Sepolia and Base, `5` on the local network |
| `EFFECTORS_CHAIN_READ_SPACING_MS` | Shortest gap between reads, in milliseconds, whoever asks for one | `1000` |
| `EFFECTORS_LOOK_ON_REQUEST_SECONDS` | A request for a task or a file the server does not know makes it read the chain only when its copy is older than this, in seconds: anyone can make such requests, and every read costs requests to the endpoint | `30` on Base Sepolia and Base, `0` on the local network |
| `EFFECTORS_CLOCK_MARGIN` | How many seconds the server waits after a deadline before opening results | `30` |

The `npm run market` and `npm run wallet` tools read the same network and wallet settings. They also use `EFFECTORS_MARKET_DIR`, the folder with the upgrade key and the record of the deployed market, by default `.effectors/market`, and `EFFECTORS_UPGRADE_PASSWORD`, the upgrade key's password for scripts and tests; left empty, the password is asked for in the terminal. `npm run operator` uses `EFFECTORS_OPERATOR_TOKEN` and `EFFECTORS_SERVER_URL`; `npm run backup` uses `EFFECTORS_DATA_DIR`.
