import { statSync } from 'node:fs';
import { EventLog, LocalFileStore } from '@smolpaws/openhands-agent';

// A filesystem with two-second timestamps can give two consecutive appends the same stamp.
const directoryTimestampResolutionMs = 2_000n;

function settledDirectoryStamp(directory: string): string | undefined {
  try {
    const { dev, ino, mtimeNs, ctimeNs } = statSync(directory, { bigint: true });
    const safeBefore = (BigInt(Date.now()) - directoryTimestampResolutionMs) * 1_000_000n;
    if (mtimeNs >= safeBefore || ctimeNs >= safeBefore) return undefined;
    return `${dev}:${ino}:${mtimeNs}:${ctimeNs}`;
  } catch {
    // The event directory may not exist yet. Let the SDK handle the current store state.
    return undefined;
  }
}

// The SDK keeps the old index when a directory listing fails. Surface that failure
// to search so a transient I/O error cannot cache an incomplete index.
class EventIndexFileStore extends LocalFileStore {
  private listingError: unknown;

  override list(filePath: string): string[] {
    try {
      return super.list(filePath);
    } catch (error) {
      this.listingError = error;
      throw error;
    }
  }

  refreshIndex(log: EventLog): void {
    this.listingError = undefined;
    log.refresh();
    if (this.listingError !== undefined) throw new Error('Failed to refresh conversation event index', { cause: this.listingError });
  }
}

export function createLocalSearchEventLog(root: string, dir: string): { log: EventLog; refreshSearchIndex: () => void } {
  const store = new EventIndexFileStore(root);
  const directory = store.getFullPath(dir);
  const log = new EventLog(store, dir, { cacheImmutableEvents: true });
  let indexedStamp: string | undefined;
  function refreshSearchIndex(): void {
    // Sample before refresh so an append racing the scan is picked up on the next search.
    const stamp = settledDirectoryStamp(directory);
    if (stamp !== undefined && stamp === indexedStamp) return;
    store.refreshIndex(log);
    indexedStamp = stamp;
  }
  return { log, refreshSearchIndex };
}
