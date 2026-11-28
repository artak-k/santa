export const COUNTER_STORE = Symbol('COUNTER_STORE');
export interface CounterStore {
  get(key: string): Promise<number>;
  /** Increment and return the new value; the key expires ttlSeconds after first increment. */
  incr(key: string, ttlSeconds: number): Promise<number>;
}
