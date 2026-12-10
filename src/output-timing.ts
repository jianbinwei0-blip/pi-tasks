import { isOutputTiming, type OutputTiming } from "./types.js";

/** Sum pairs, not displayed rates. Do not mutate persisted or previously returned samples. */
export function mergeOutputTiming(previous: OutputTiming | undefined, next: OutputTiming): OutputTiming {
  return previous ? {
    tokens: previous.tokens + next.tokens,
    durationMs: previous.durationMs + next.durationMs,
    source: previous.source === next.source ? next.source : "mixed",
  } : next;
}

interface ProviderEvent {
  provider: string;
  model: string;
  data: unknown;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

/** Only explicit decode counters, with documented units. Prompt/total/queue timings are not decode time. */
function providerTiming({ data, provider }: ProviderEvent): OutputTiming | undefined {
  const frame = record(data);
  if (!frame) return undefined;
  const llama = record(frame.timings);
  const groq = record(record(frame.x_groq)?.usage) ?? (provider === "groq" ? record(frame.usage) : undefined);
  let tokens: unknown;
  let durationMs: unknown;
  if (llama?.predicted_ms !== undefined) {
    tokens = llama.predicted_n;
    durationMs = llama.predicted_ms;
  } else if (frame.done === true && typeof frame.eval_duration === "number") {
    tokens = frame.eval_count;
    durationMs = frame.eval_duration / 1e6; // Ollama nanoseconds
  } else if (typeof groq?.completion_time === "number") {
    tokens = groq.completion_tokens;
    durationMs = groq.completion_time * 1000; // Groq seconds
  } else {
    return undefined;
  }
  const sample = { tokens, durationMs, source: "provider" };
  return isOutputTiming(sample) ? sample : undefined;
}

interface ResponseEnd {
  provider: string;
  model: string;
  responseId?: string;
  usage: { output: number };
  timestamp: number;
  durationMs?: number; // Newer Pi: monotonic request duration, NOT provider decode time.
  stopReason: string;
}

/** Ephemeral state for one foreground model response. Never retain content or time tools. */
export class ResponseTimer {
  private turn?: { wall: number; mono: number };
  private requestStart?: number;
  private retried = false;
  private native?: { provider: string; model: string; id?: string; sample: OutputTiming };
  private first?: { tokens: number; at: number };
  private last?: { tokens: number; at: number };

  reset() {
    this.turn = undefined;
    this.requestStart = undefined;
    this.retried = false;
    this.native = undefined;
    this.first = this.last = undefined;
  }

  startTurn() {
    this.reset();
    this.turn = { wall: Date.now(), mono: performance.now() };
  }

  startRequest() {
    this.retried = this.requestStart !== undefined;
    this.native = undefined;
    this.first = this.last = undefined;
    this.requestStart = performance.now();
  }

  observeProvider(event: ProviderEvent) {
    const sample = providerTiming(event);
    if (sample) {
      const id = record(event.data)?.id;
      this.native = { provider: event.provider, model: event.model, id: typeof id === "string" ? id : undefined, sample };
    }
  }

  /** A chunk isn't a token. Only sample when the provider supplies a cumulative count on output. */
  observeOutput(tokens: number) {
    if (!Number.isSafeInteger(tokens) || tokens <= 0 || tokens === this.last?.tokens) return;
    const point = { tokens, at: performance.now() };
    if (!this.last || tokens < this.last.tokens) this.first = point;
    this.last = point;
  }

  finish(message: ResponseEnd): OutputTiming | undefined {
    try {
      const tokens = message.usage.output;
      if (!Number.isSafeInteger(tokens) || tokens <= 0 || message.stopReason === "deferred") return undefined;
      const native = this.native;
      if (native && native.provider === message.provider && native.model === message.model
        && (!native.id || !message.responseId || native.id === message.responseId)
        && native.sample.tokens === tokens) return native.sample;

      // Do not divide all output (including hidden reasoning / the first buffered chunk)
      // by the time between two visible deltas. Match the numerator to that exact interval.
      if (this.first && this.last?.tokens === tokens && tokens > this.first.tokens) {
        const durationMs = this.last.at - this.first.at;
        if (durationMs >= 1) return { tokens: tokens - this.first.tokens, durationMs, source: "stream" };
      }

      // For unmetered streams, prefer Pi's own response timer. On older hosts observe
      // the request hook, or map the assistant's request timestamp onto this turn's clock.
      const now = performance.now();
      const reported = message.durationMs;
      let durationMs = typeof reported === "number" && Number.isFinite(reported) && reported >= 0 ? reported : undefined;
      if (durationMs === undefined || this.retried) {
        const turn = this.turn;
        if (turn && message.timestamp < turn.wall) return undefined; // e.g. a deferred/replayed result
        const start = this.requestStart ?? (turn && message.timestamp >= turn.wall
          ? turn.mono + (message.timestamp - turn.wall) : undefined);
        // Pi's logical request timer can span an earlier failed dispatch and its backoff.
        if (start !== undefined) durationMs = Math.min(durationMs ?? Infinity, now - start);
      }
      // Sub-millisecond client delivery can just be a buffered or synthetic response.
      return durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 1
        ? { tokens, durationMs, source: "request" } : undefined;
    } finally {
      this.reset();
    }
  }
}
