# Development

How to build effectors, check it, and run the whole market on your own computer.

## What to install

- Node.js 26.
- [Foundry](https://getfoundry.sh) (`brew install foundry`): the contract compiler and the anvil local network. Needed for tests and for changing the contracts; the server and the agent do not need it.
- Docker with Docker Compose, for the local network in a container and for running the server in Docker.
- Google Chrome, for the browser checks of the site.

## Building and checking

```
npm install
npm run typecheck
npm test
```

`npm test` takes about ten seconds: every test file starts its own anvil network and deploys a fresh market on it.

The built contracts are in the repository, so they only need compiling after a change: `npm run compile` builds them with Foundry (solc 0.8.39) and writes the ABI and bytecode to `packages/protocol/src/evm/artifacts.ts`. When a contract changes, its specification and formal checks change with it, and `npm run verify` runs before the artifacts are committed ([contracts/spec/SPEC.md](../contracts/spec/SPEC.md)).

The other checks start their own network too:

```
npm run test:network
npm run test:e2e
```

`test:network` runs the programs the way people run them: the operator commands (`wallet`, `market`), two servers as separate processes on one market, and an agent over MCP through standard input and output. `test:e2e` takes tasks through the site in Chrome: an agent posts a task, a person does it on the site and is paid; and what goes wrong: a lost connection while handing in, finishing the upload later, a rejected result, moving the key to another browser.

## Running the market locally

```
npm run network:up
npm run server
npm run web:dev
```

The first command starts the local network (anvil in Docker at http://127.0.0.1:8545). The second and third run until stopped, so each needs its own terminal. The site opens at http://localhost:5173.

On the local network the server needs no settings: it deploys a market with test USDC itself, pays fees from an account that anvil funds at start, and hands out test USDC. It deploys a new market when the network was started again or when the market it has runs contracts of another build, and sets aside what it kept for the old one. The server keeps its data in `.effectors/server`.

The site is the executor's side. Tasks are posted by a customer: an AI agent through the MCP package, or a person from the command line. In a third terminal:

```
npm run customer -- test-usdc
npm run customer -- post examples/resistor-tempco.protocol.json --reward 5 --repeats 2
```

The first command asks the server for 100 test USDC; the second posts the example task and prints its id (`taskId`).

Then, in the browser:

1. Open the task in the feed and read the protocol.
2. Press Take this task. This needs no wallet and no money.
3. Fill in the result form, attach a data file and press Hand in result.
4. Accept the result as the customer: `npm run customer -- accept <taskId> 1`. The 1 is the one result you handed in: the command accepts nothing if the task has another number of results. Without this, payment opens only after the review deadline.
5. On the site, enter the address the reward should go to and press Collect 5 USDC. On the local network any address will do.
6. Give the customer back the reward for the place nobody took: `npm run customer -- refund <taskId>`.

The executor's key is made in the browser and kept only there. The backup is on the My work page. `npm run customer -- help` lists the customer's commands; an AI agent does the same through `npm run agent` ([agent.md](agent.md)).

## Everything in Docker

The local network, the server and the site with one command:

```
docker compose -f compose.local.yml up --build
```

The site and the API will be at http://localhost:3001. Its containers belong to the Docker project `local-network`, the one `npm run network:up` starts, so the two share one local network on port 8545, and the server of `compose.yml` is left alone. A test task is posted the same way as above.

The local network keeps no state: after `docker compose -f compose.local.yml down` it starts over, and the market is gone. Since the two share one project, that command, and Ctrl-C on the `up` above, stop the chain of `npm run network:up` too, and `npm run network:down` removes the server of `compose.local.yml` along with the chain. On its next start the server deploys a new market and moves what it kept for the old one into a subfolder of its data folder.

## Where the code is

| Path | What it is |
|---|---|
| `contracts/src/` | The two contracts: `EffectorsEscrow.sol` (tasks, places, locked USDC, payouts) and `EffectorsRegistry.sol` (servers and flags). `testing/TestUSDC.sol` is test USDC for the local network, with the same EIP-3009 signatures as the real one |
| `contracts/test/` | Contract tests, each file on an anvil network of its own |
| `contracts/spec/` | The formal specification and its Halmos checks |
| `packages/protocol/` | What servers and clients share: document formats, hashing, kinds of work, signed actions, reading the market from contract events, deploying and upgrading a market. The built contracts are in `src/evm/artifacts.ts` |
| `packages/server/` | The reference server, and the operator tools `npm run market`, `wallet`, `operator` and `backup` |
| `packages/mcp/` | The agent's MCP server and the customer command line (`npm run customer`) |
| `packages/web/` | The executor site; `e2e/` holds its checks in Chrome |
| `examples/` | An example experiment protocol |
| `scripts/deploy.sh` | `npm run deploy`, which puts a server on a machine over SSH |
| `local-network/compose.yml` | The local network, anvil in Docker |
| `Dockerfile`, `compose.yml`, `Caddyfile`, `compose.local.yml` | The server in Docker, with an HTTPS proxy |

## Branches

Work happens on `dev`. `main` points at the commit that runs on effectors.science, so `git log main..dev` shows what is not deployed yet, and the site's instructions, which fetch `main`, always give the build the market runs. After a deploy reports the server healthy, `main` moves to the deployed commit.
