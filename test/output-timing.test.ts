import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResponseTimer } from "../src/output-timing.js";

describe("per-response output timing", () => {
  let timer: ResponseTimer;
  const message = (output = 100) => ({
    provider: "local", model: "test", usage: { output }, timestamp: Date.now(), stopReason: "stop",
  });
  beforeEach(() => {
    vi.useFakeTimers();
    timer = new ResponseTimer();
    timer.startTurn();
    timer.startRequest();
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    { timings: { predicted_n: 100, predicted_ms: 2500, prompt_ms: 60_000 } },
    { done: true, eval_count: 100, eval_duration: 2_500_000_000, total_duration: 80_000_000_000 },
    { x_groq: { usage: { completion_tokens: 100, completion_time: 2.5, queue_time: 90 } } },
  ])("prefers a matched server decode measurement to client clocks", data => {
    const msg = message();
    timer.observeOutput(25);
    vi.advanceTimersByTime(1000);
    timer.observeOutput(100);
    timer.observeProvider({ ...msg, data });
    expect(timer.finish({ ...msg, durationMs: 18_000 })).toEqual({ tokens: 100, durationMs: 2500, source: "provider" });
  });

  it.each([
    { data: { timings: { predicted_n: 99, predicted_ms: 1 } } },
    { data: { timings: { predicted_n: 100, predicted_ms: -1 } } },
    { data: { timings: { predicted_n: 100, predicted_ms: 1 } }, model: "other-model" },
    { data: { id: "failed-attempt", timings: { predicted_n: 100, predicted_ms: 1 } } },
    { data: { done: true, eval_count: 100, eval_duration: Infinity } },
    { data: { model: "test", durationMs: 1, prompt_eval_duration: 5000 } },
  ])("does not substitute unrelated, invalid, or prompt timings", frame => {
    const msg = message();
    timer.observeProvider({ ...msg, ...frame });
    expect(timer.finish({ ...msg, responseId: "final-attempt", durationMs: 5000 })).toEqual({ tokens: 100, durationMs: 5000, source: "request" });
  });

  it("times only the tokens between distinct cumulative observations, not a buffered first chunk", () => {
    const msg = message();
    vi.advanceTimersByTime(10_000);
    timer.observeOutput(0);
    timer.observeOutput(40);
    vi.advanceTimersByTime(1000);
    timer.observeOutput(100);
    vi.advanceTimersByTime(30_000);
    timer.observeOutput(100); // A repeated counter must not stretch the interval.
    expect(timer.finish(msg)).toEqual({ tokens: 60, durationMs: 1000, source: "stream" });
  });

  it("uses the whole request for hidden or unmetered output, not a near-instant delivery burst", () => {
    const msg = message();
    vi.advanceTimersByTime(15_000);
    timer.observeOutput(40);
    timer.observeOutput(100);
    expect(timer.finish(msg)).toEqual({ tokens: 100, durationMs: 15_000, source: "request" });
  });

  it("drops attempt state at retry and never carries timing into a subsequent response", () => {
    const msg = message();
    timer.observeProvider({ ...msg, data: { timings: { predicted_n: 100, predicted_ms: 1 } } });
    vi.advanceTimersByTime(30_000);
    timer.startRequest();
    vi.advanceTimersByTime(4000);
    expect(timer.finish({ ...msg, durationMs: 34_000 })).toEqual({ tokens: 100, durationMs: 4000, source: "request" });
    vi.advanceTimersByTime(60_000);
    expect(timer.finish(msg)).toBeUndefined();
  });

  it("can map an older host's assistant request timestamp inside its observed turn", () => {
    timer.startTurn();
    vi.advanceTimersByTime(20_000); // Context setup, not generation.
    const msg = message();
    vi.advanceTimersByTime(3500);
    expect(timer.finish(msg)).toEqual({ tokens: 100, durationMs: 3500, source: "request" });
  });

  it("does not turn missing usage, zero time, or deferred historical data into a rate", () => {
    expect(timer.finish(message(0))).toBeUndefined();
    expect(timer.finish({ ...message(), durationMs: 0 })).toBeUndefined();
    const earlier = message();
    vi.advanceTimersByTime(60_000);
    timer.startTurn();
    timer.startRequest();
    vi.advanceTimersByTime(4000);
    expect(timer.finish(earlier)).toBeUndefined();
    expect(timer.finish({ ...message(), durationMs: 5000, stopReason: "deferred" })).toBeUndefined();
  });
});
