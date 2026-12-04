// The clock the approval dwells and locks run on: milliseconds since the JS context started, which never goes backwards
// and does not follow the wall clock, so a clock change (a forward jump, a timezone or manual change) cannot skip a dwell
// or end a lock early. The test clock moves it with the timers.
export const monotonic = (): number => performance.now();
