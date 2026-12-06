import { statSync } from 'node:fs';
import type { EventLog } from '@smolpaws/openhands-agent';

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

/** Refresh a local append-only directory index only when its entries may have changed. */
export function createSearchIndexRefresh(eventLog: EventLog, eventDirectory?: string): () => void {
  if (eventDirectory === undefined) return () => eventLog.refresh();
  let indexedStamp: string | undefined;
  return () => {
    // Sample before refresh so an append racing the scan is picked up on the next search.
    const stamp = settledDirectoryStamp(eventDirectory);
    if (stamp !== undefined && stamp === indexedStamp) return;
    eventLog.refresh();
    indexedStamp = stamp;
  };
}
