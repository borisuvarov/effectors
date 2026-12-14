// Command-line entry: `npm run server` from the repository root.

import { ConfigError, configFromEnv } from './config.js';
import { AlreadyServing } from './app.js';
import { startServer } from './server.js';

// The libraries under the wallet reject promises nobody waits for when a
// connection drops. A server that pays fees for others stays up and says so.
process.on('unhandledRejection', (reason) => {
  console.error(`[server] unhandled failure: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`);
});

try {
  const server = await startServer({ config: configFromEnv() });
  let closing = false;
  const stop = () => {
    if (closing) return;
    closing = true;
    console.log('[server] stopping...');
    server.close().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} catch (error) {
  // A wrong setting is the operator's to fix: say what, without a stack trace.
  console.error(
    error instanceof ConfigError ? `Configuration: ${error.message}` : error instanceof AlreadyServing ? error.message : error,
  );
  process.exit(1);
}
