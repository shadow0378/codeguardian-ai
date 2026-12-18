// Unlike AbortSignal.timeout(), this timer keeps a CLI waiting for an unresponsive provider alive until it is recorded.
export function deadline(ms: number, parent?: AbortSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return {
    signal: parent ? AbortSignal.any([parent, controller.signal]) : controller.signal,
    close: () => clearTimeout(timer)
  };
}

// Abandon uncooperative providers and callbacks without letting a late resolution publish results.
export async function bounded<T>(signal: AbortSignal, execute: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    const result = await Promise.race([execute(), stopped]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
