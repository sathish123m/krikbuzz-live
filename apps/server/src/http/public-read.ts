// Batch identical public GETs before starting the database read. Never attach a
// new request to an old snapshot: a scoring write may already have completed.
export function batchPublicRead<Args extends unknown[], Result>(
  read: (...args: Args) => Promise<Result>,
) {
  const waiting = new Map<string, Promise<Result>>();
  return (...args: Args): Promise<Result> => {
    const key = JSON.stringify(args);
    const existing = waiting.get(key);
    if (existing) return existing;
    const result = new Promise<void>((resolve) => setTimeout(resolve, 8)).then(() => {
      waiting.delete(key);
      return read(...args);
    });
    waiting.set(key, result);
    return result;
  };
}
