// Command-line entry: an MCP server over stdio for one customer agent.
// The environment variables it reads are listed in setup.ts.

import './quiet.js';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { ConfigError } from '@effectors/protocol/node';
import { setUp } from './setup.js';
import { createMcpServer } from './tools.js';

try {
  const { agent, warmUp, stop: stopWallet } = setUp();
  // Reading the market from the chain takes a while the first time: start now, so the first tool call waits less.
  warmUp().catch((error: unknown) => console.error(`[effectors] the wallet is not open yet: ${String(error)}`));
  const handle = serveStdio(() => createMcpServer(agent));

  let closing = false;
  const stop = () => {
    if (closing) return;
    closing = true;
    Promise.allSettled([handle.close(), stopWallet()]).finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.stdin.on('close', stop);
} catch (error) {
  console.error(error instanceof ConfigError ? `Configuration: ${error.message}` : error);
  process.exit(1);
}
