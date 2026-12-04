import type { RatingRecord } from "./types";

export interface InflightEntry {
  promise: Promise<RatingRecord>;
  initiatorQuotaKey: string | null;
}

const globalForInflight = globalThis as unknown as {
  __xWorthReadInflight?: Map<string, InflightEntry>;
};

function getInflightMap(): Map<string, InflightEntry> {
  if (!globalForInflight.__xWorthReadInflight) {
    globalForInflight.__xWorthReadInflight = new Map();
  }
  return globalForInflight.__xWorthReadInflight;
}

export function getInflightEntry(tweetId: string): InflightEntry | undefined {
  return getInflightMap().get(tweetId);
}

/**
 * Registers a new single-flight promise for tweetId and removes it automatically
 * when settled. Must be called synchronously right after checking getInflightEntry.
 */
export function registerInflightTask(
  tweetId: string,
  initiatorQuotaKey: string | null,
  task: () => Promise<RatingRecord>
): InflightEntry {
  const map = getInflightMap();
  const promise = Promise.resolve()
    .then(task)
    .finally(() => {
      const current = map.get(tweetId);
      if (current?.promise === promise) {
        map.delete(tweetId);
      }
    });

  const entry: InflightEntry = {
    promise,
    initiatorQuotaKey,
  };
  map.set(tweetId, entry);
  return entry;
}

export function clearInflightEntriesForTests(): void {
  getInflightMap().clear();
}
