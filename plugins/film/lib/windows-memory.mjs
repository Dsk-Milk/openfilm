// @ts-check
import { freemem } from 'node:os';

/**
 * On Windows, Chromium's swapFree is GlobalMemoryStatusEx.ullAvailPageFile in KiB,
 * the remaining commit allowance. It can limit an export even with RAM available.
 * Only Studio's Electron process exposes it. Plain Node can still check physical RAM.
 * @param {{ platform: string, getSystemMemoryInfo?: () => { swapFree?: number } }} [runtime]
 */
export function windowsCommitAvailable(runtime = process) {
  if (runtime.platform !== 'win32') return;
  try {
    const kb = runtime.getSystemMemoryInfo?.().swapFree;
    if (kb != null && Number.isFinite(kb) && kb >= 0) return kb * 1024;
  } catch { /* OS counters unavailable */ }
}

/** Commit headroom the monitor keeps for Windows and other apps before it calls memory low. */
const WINDOWS_COMMIT_LOW = 2 ** 30;
const FREE_LOW = 512 * 2 ** 20;
const CRITICAL_LOW = 256 * 2 ** 20;

/** @typedef {{ free: number, commit?: number }} Snapshot */
const snapshot = () => ({ free: freemem(), commit: windowsCommitAvailable() });

/** @param {boolean} freeShort @param {boolean} commitShort @param {number} workers */
function lowMemoryMessage(freeShort, commitShort, workers) {
  const shortage = !commitShort ? 'memory' : freeShort ? 'physical memory and committed memory' : 'committed memory (RAM and page file)';
  const advice = commitShort ? 'Close unused apps or let Windows enlarge its page file.' : 'Close unused apps.';
  const parallel = workers > 1 ? ' You can also reduce the number of render workers.' : '';
  return `OpenFilm stopped the export because Windows is low on ${shortage}. ${advice}${parallel}`;
}

/**
 * Decline to start at critical pressure. Once rendering, tolerate a single brief dip.
 * @param {(error: Error & { code: string }) => void} onLow
 * @param {{ read?: () => Snapshot, workerLimit?: () => number }} [options]
 */
export function watchWindowsMemory(onLow, { read = snapshot, workerLimit = () => 0 } = {}) {
  const first = read();
  /** @type {{ freeMemoryAtStartBytes: number, minFreeMemoryBytes: number, commitAvailableAtStartBytes?: number, minCommitAvailableBytes?: number }} */
  const stats = { freeMemoryAtStartBytes: first.free, minFreeMemoryBytes: first.free };
  if (first.commit != null) stats.commitAvailableAtStartBytes = first.commit;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  let wasLow = false;
  /** @param {Snapshot} sample */
  function check({ free, commit }, initial = false) {
    stats.minFreeMemoryBytes = Math.min(stats.minFreeMemoryBytes, free);
    if (commit != null) stats.minCommitAvailableBytes = Math.min(stats.minCommitAvailableBytes ?? commit, commit);
    const freeShort = free < FREE_LOW;
    const commitShort = commit != null && commit < WINDOWS_COMMIT_LOW;
    const low = freeShort || commitShort;
    if (low && (initial || wasLow || Math.min(free, commit ?? Infinity) < CRITICAL_LOW)) {
      const error = new Error(lowMemoryMessage(freeShort, commitShort, initial ? 0 : workerLimit()));
      onLow(Object.assign(error, { code: 'EXPORT_MEMORY_LOW' }));
      return;
    }
    wasLow = low;
    timer = setTimeout(() => check(read()), 500);
    timer.unref?.();
  }
  check(first, true);
  return { stop: () => clearTimeout(timer), stats };
}

/**
 * The Studio process can observe the whole machine while the Node renderer is busy.
 * Wait for its cleanup before retrying an automatic, parallel export with one browser.
 * Keep a user cancellation separate from an abort caused by memory pressure.
 * @template T
 * @param {(options: { signal: AbortSignal, commitAvailableBytes?: number, workers?: number, onWorkerLimit: (n: number) => void }) => Promise<T>} render
 * @param {{ signal: AbortSignal, auto: boolean, retrying: () => void,
 *   record: (stats: ReturnType<typeof watchWindowsMemory>['stats'], workers: number) => void, read?: () => Snapshot }} options
 */
export async function renderWithWindowsMemory(render, { signal, auto, retrying, record, read }) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const pressure = new AbortController();
    let workers = 0;
    const watch = watchWindowsMemory(error => pressure.abort(error), { read, workerLimit: () => workers });
    try {
      pressure.signal.throwIfAborted();
      return await render({ signal: AbortSignal.any([signal, pressure.signal]), commitAvailableBytes: watch.stats.commitAvailableAtStartBytes,
        ...(attempt ? { workers: 1 } : {}), onWorkerLimit: n => { workers = n; } });
    } catch (error) {
      signal.throwIfAborted();
      const failure = pressure.signal.reason ?? error;
      // A stalled frame alone could be a loop. Only retry it if memory also dipped into the system reserve.
      const tight = Math.min(watch.stats.minFreeMemoryBytes, watch.stats.minCommitAvailableBytes ?? Infinity) < 2 * 2 ** 30;
      const stalled = tight && /^frame\(.*?\) did not finish within /.test(failure?.message);
      if (!auto || attempt || workers <= 1 || (!pressure.signal.aborted && failure?.code !== 'ENCODER_OOM' && !stalled)) throw failure;
    } finally {
      watch.stop();
      record(watch.stats, workers);
    }
    retrying();
  }
}
