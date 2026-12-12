// A local bootstrap can commit before daemon initialization. External joins only change
// durable state, so poll for enrollment until activate() finds an account.
export function daemonActivation(activate: () => Promise<boolean>, report: (error: unknown) => void,
  initialDelay = 1_000, maxDelay = 30_000) {
  let initialized = false;
  let done = false;
  let inFlight: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = initialDelay;

  function attempt(): Promise<void> | undefined {
    if (!initialized || done || inFlight) return inFlight;
    clearTimeout(timer);
    let nextDelay = initialDelay;
    inFlight = Promise.resolve().then(activate).then(active => {
      if (active) done = true;
      delay = initialDelay;
    }).catch(error => {
      report(error);
      nextDelay = delay;
      delay = Math.min(delay * 2, maxDelay);
    }).finally(() => {
      inFlight = undefined;
      if (done) return;
      timer = setTimeout(attempt, nextDelay);
    });
    return inFlight;
  }

  return {
    start() { initialized = true; return attempt(); },
    identityCommitted: attempt,
    stop() { done = true; clearTimeout(timer); return inFlight; },
  };
}
