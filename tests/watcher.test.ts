import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RefreshScheduler, SerialQueue } from "../src/watcher";

/** Flush the microtask chain a scheduler continuation rides on. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("RefreshScheduler", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("coalesces a burst of triggers into one refresh", async () => {
    let runs = 0;
    const s = new RefreshScheduler(async () => {
      runs++;
    }, 300);
    for (let i = 0; i < 10; i++) s.trigger();
    expect(runs).toBe(0);
    vi.advanceTimersByTime(299);
    expect(runs).toBe(0);
    vi.advanceTimersByTime(1);
    await flush();
    expect(runs).toBe(1);
  });

  it("queues exactly one follow-up for triggers during a refresh", async () => {
    const resolvers: Array<() => void> = [];
    let runs = 0;
    const s = new RefreshScheduler(
      () =>
        new Promise<void>((resolve) => {
          runs++;
          resolvers.push(resolve);
        }),
      300
    );

    s.trigger();
    vi.advanceTimersByTime(300);
    await flush();
    expect(runs).toBe(1);

    // Three signals land while refresh #1 is still running.
    s.trigger();
    s.trigger();
    vi.advanceTimersByTime(300);
    s.trigger();
    vi.advanceTimersByTime(300);
    await flush();
    expect(runs).toBe(1);

    resolvers[0]();
    await flush();
    expect(runs).toBe(2);

    resolvers[1]();
    await flush();
    expect(runs).toBe(2);
  });

  it("runs again after a completed refresh when a new trigger arrives", async () => {
    let runs = 0;
    const s = new RefreshScheduler(async () => {
      runs++;
    }, 300);
    s.trigger();
    vi.advanceTimersByTime(300);
    await flush();
    s.trigger();
    vi.advanceTimersByTime(300);
    await flush();
    expect(runs).toBe(2);
  });

  it("detach stops pending and future refreshes", async () => {
    let runs = 0;
    const s = new RefreshScheduler(async () => {
      runs++;
    }, 300);
    s.trigger();
    s.detach();
    vi.advanceTimersByTime(1000);
    await flush();
    s.trigger();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(runs).toBe(0);
  });

  it("triggerNow skips the debounce but shares the running gate", async () => {
    const resolvers: Array<() => void> = [];
    let runs = 0;
    const s = new RefreshScheduler(
      () =>
        new Promise<void>((resolve) => {
          runs++;
          resolvers.push(resolve);
        }),
      300
    );

    s.triggerNow();
    await flush();
    expect(runs).toBe(1);

    // An immediate refresh requested while one is running queues instead
    // of producing a second concurrent git status run.
    s.triggerNow();
    await flush();
    expect(runs).toBe(1);

    resolvers[0]();
    await flush();
    expect(runs).toBe(2);
  });

  it("triggerNow cancels a pending debounced trigger instead of doubling", async () => {
    let runs = 0;
    const s = new RefreshScheduler(async () => {
      runs++;
    }, 300);
    s.trigger();
    s.triggerNow();
    await flush();
    expect(runs).toBe(1);
    vi.advanceTimersByTime(1000);
    await flush();
    expect(runs).toBe(1);
  });

  it("triggerNow after detach does nothing", async () => {
    let runs = 0;
    const s = new RefreshScheduler(async () => {
      runs++;
    }, 300);
    s.detach();
    s.triggerNow();
    await flush();
    expect(runs).toBe(0);
  });

  it("does not run the queued follow-up after detach", async () => {
    const resolvers: Array<() => void> = [];
    let runs = 0;
    const s = new RefreshScheduler(
      () =>
        new Promise<void>((resolve) => {
          runs++;
          resolvers.push(resolve);
        }),
      300
    );
    s.trigger();
    vi.advanceTimersByTime(300);
    await flush();
    s.trigger();
    vi.advanceTimersByTime(300);
    await flush();
    s.detach();
    resolvers[0]();
    await flush();
    expect(runs).toBe(1);
  });
});

describe("SerialQueue", () => {
  it("queues a write requested while one is in flight, in order", async () => {
    const q = new SerialQueue();
    const events: string[] = [];
    let releaseFirst!: () => void;
    const first = q.run(
      () =>
        new Promise<void>((resolve) => {
          events.push("first-start");
          releaseFirst = () => {
            events.push("first-end");
            resolve();
          };
        })
    );
    const second = q.run(async () => {
      events.push("second");
    });
    // Give the second op every chance to run early if the queue is broken.
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["first-start"]);
    expect(q.busy).toBe(true);
    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual(["first-start", "first-end", "second"]);
    expect(q.busy).toBe(false);
  });

  it("a failing operation does not break the chain", async () => {
    const q = new SerialQueue();
    const first = q.run(async () => {
      throw new Error("boom");
    });
    let ran = false;
    const second = q.run(async () => {
      ran = true;
    });
    await expect(first).rejects.toThrow("boom");
    await second;
    expect(ran).toBe(true);
    expect(q.busy).toBe(false);
  });

  it("busy reflects queued depth, not just the running op", async () => {
    const q = new SerialQueue();
    let release!: () => void;
    void q.run(() => new Promise<void>((resolve) => (release = () => resolve())));
    const second = q.run(async () => undefined);
    expect(q.busy).toBe(true);
    // The first op starts on a microtask; let it run so `release` exists.
    await Promise.resolve();
    release();
    await second;
    expect(q.busy).toBe(false);
  });
});
