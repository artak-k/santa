export const CLOCK = 'CLOCK';
/** One time source for anything that compares or stamps times (invoice TTL etc.). Injectable for tests. */
export interface Clock {
  now(): Date;
}
export const systemClock: Clock = { now: () => new Date() };
