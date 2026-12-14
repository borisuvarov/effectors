// Waiting for a server to catch up with the chain. A call is applied on chain
// a few seconds before the server's copy shows it.

const delay = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

/**
 * Reads again every second until `done` says the answer is the awaited one,
 * or `seconds` have gone. Returns the last answer either way: a server that
 * is slow to notice is not a failure of what the person did.
 */
export async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, seconds = 45): Promise<T> {
  for (let tries = 0; ; tries++) {
    const value = await read();
    if (done(value) || tries >= seconds) return value;
    await delay(1000);
  }
}

/**
 * Runs `work`, and again while `pauseFor` gives a pause in milliseconds for
 * the failure of this attempt. When it gives null the failure is final.
 */
export async function retrying<T>(work: () => Promise<T>, pauseFor: (error: unknown, attempt: number) => number | null): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      const pause = pauseFor(error, attempt);
      if (pause === null) throw error;
      await delay(pause);
    }
  }
}

/** Fails with `message` if `work` has not settled after `seconds`. The work itself is not stopped. */
export function within<T>(seconds: number, message: string, work: Promise<T>): Promise<T> {
  let timer = 0;
  const late = new Promise<never>((_resolve, reject) => {
    timer = window.setTimeout(() => reject(new Error(message)), seconds * 1000);
  });
  return Promise.race([work, late]).finally(() => window.clearTimeout(timer));
}
