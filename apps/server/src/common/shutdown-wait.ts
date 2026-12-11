/** How long a service may hold up a shutdown for work it has under way. */
const SHUTDOWN_WAIT_MS = 5000;

/** Wait for `work` as the server stops, and go on without it when it takes too long. */
export async function shutdownWait(work: Promise<unknown>): Promise<void> {
  await Promise.race([
    work,
    new Promise((resolve) => setTimeout(resolve, SHUTDOWN_WAIT_MS).unref()),
  ]);
}
