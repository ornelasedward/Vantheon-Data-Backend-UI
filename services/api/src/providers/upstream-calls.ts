// Running count of upstream HTTP calls per provider, one log line per call. No metrics system yet.
export function createUpstreamCounter(log: { info(obj: object, msg: string): void }) {
  const counts = new Map<string, number>();
  return {
    record(provider: string, path: string): void {
      const upstreamCalls = (counts.get(provider) ?? 0) + 1;
      counts.set(provider, upstreamCalls);
      log.info({ provider, path, upstreamCalls }, 'upstream call');
    },
    count: (provider: string): number => counts.get(provider) ?? 0,
  };
}
