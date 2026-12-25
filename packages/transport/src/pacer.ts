import {
  DEFAULT_BUFFERED_AMOUNT_LOW_THRESHOLD_BYTES,
  SCTP_WINDOW_BYTES,
} from "@browser-swarm-ai/protocol";

export interface DataChannelLike {
  readonly label: string;
  readonly readyState: "connecting" | "open" | "closing" | "closed";
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  binaryType: string;
  send(data: Uint8Array<ArrayBuffer> | ArrayBuffer): void;
  close(): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
}

export type PacingState = "open" | "backpressured" | "closed";

export interface PacerMetrics {
  readonly framesSent: number;
  readonly bytesSent: number;
  readonly backpressureWaits: number;
  readonly state: PacingState;
}

export interface SctpChannelPacerOptions {
  readonly lowThresholdBytes?: number;
  readonly maxBufferedBytes?: number;
  readonly drainTimeoutMs?: number;
}

/**
 * SCTP-aware data channel pacer respecting the 128 KiB browser SCTP window.
 * Serializes sends per channel via an internal mutex queue and re-checks
 * `bufferedAmount` in a loop after `bufferedamountlow` so concurrent callers
 * never overshoot `SCTP_WINDOW_BYTES` (131,072 bytes).
 */
export class SctpChannelPacer {
  public readonly channel: DataChannelLike;
  public readonly lowThresholdBytes: number;
  public readonly maxBufferedBytes: number;
  private readonly drainTimeoutMs: number;
  private framesSent = 0;
  private bytesSent = 0;
  private backpressureWaits = 0;
  private state: PacingState;
  private sendQueue: Promise<void> = Promise.resolve();

  public constructor(
    channel: DataChannelLike,
    options: SctpChannelPacerOptions = {},
  ) {
    this.channel = channel;
    this.lowThresholdBytes = Math.min(
      Math.max(1, options.lowThresholdBytes ?? DEFAULT_BUFFERED_AMOUNT_LOW_THRESHOLD_BYTES),
      DEFAULT_BUFFERED_AMOUNT_LOW_THRESHOLD_BYTES,
    );
    this.maxBufferedBytes = Math.min(
      Math.max(this.lowThresholdBytes, options.maxBufferedBytes ?? SCTP_WINDOW_BYTES),
      SCTP_WINDOW_BYTES,
    );
    this.drainTimeoutMs = Math.max(250, options.drainTimeoutMs ?? 15_000);
    this.channel.binaryType = "arraybuffer";
    this.channel.bufferedAmountLowThreshold = this.lowThresholdBytes;
    this.state = channel.readyState === "closed" ? "closed" : "open";
  }

  public getMetrics(): PacerMetrics {
    return {
      framesSent: this.framesSent,
      bytesSent: this.bytesSent,
      backpressureWaits: this.backpressureWaits,
      state: this.channel.readyState === "closed" ? "closed" : this.state,
    };
  }

  private needsBackpressure(incomingFrameBytes: number): boolean {
    return (
      this.channel.bufferedAmount + incomingFrameBytes > this.maxBufferedBytes ||
      this.channel.bufferedAmount >= this.lowThresholdBytes
    );
  }

  private waitForBufferDrainOnce(incomingFrameBytes: number): Promise<void> {
    if (this.channel.readyState !== "open") {
      this.state = "closed";
      return Promise.reject(new Error("data channel is not open"));
    }
    if (!this.needsBackpressure(incomingFrameBytes)) {
      return Promise.resolve();
    }

    this.state = "backpressured";
    this.backpressureWaits += 1;

    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.channel.removeEventListener("bufferedamountlow", onLow);
        this.channel.removeEventListener("close", onClose);
        this.channel.removeEventListener("error", onClose);
      };

      const onLow = () => {
        if (!this.needsBackpressure(incomingFrameBytes)) {
          cleanup();
          this.state = "open";
          resolve();
        }
      };

      const onClose = () => {
        cleanup();
        this.state = "closed";
        reject(new Error("data channel closed while waiting for SCTP drain"));
      };

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("timed out waiting for SCTP bufferedamountlow"));
      }, this.drainTimeoutMs);

      this.channel.addEventListener("bufferedamountlow", onLow);
      this.channel.addEventListener("close", onClose);
      this.channel.addEventListener("error", onClose);

      // Re-check in case bufferedAmount drained before listener attachment
      if (!this.needsBackpressure(incomingFrameBytes)) {
        cleanup();
        this.state = "open";
        resolve();
      }
    });
  }

  private async sendFrameSerialized(frame: Uint8Array): Promise<void> {
    if (frame.byteLength > this.maxBufferedBytes) {
      throw new Error(
        `frame (${frame.byteLength} bytes) exceeds SCTP window bound (${this.maxBufferedBytes} bytes)`,
      );
    }

    const sendBuf =
      frame.buffer instanceof ArrayBuffer &&
      frame.byteOffset === 0 &&
      frame.byteLength === frame.buffer.byteLength
        ? (frame as Uint8Array<ArrayBuffer>)
        : new Uint8Array(frame);

    while (this.needsBackpressure(sendBuf.byteLength)) {
      if (this.channel.readyState !== "open") {
        this.state = "closed";
        throw new Error("cannot send on non-open data channel");
      }
      await this.waitForBufferDrainOnce(sendBuf.byteLength);
    }

    if (this.channel.readyState !== "open") {
      this.state = "closed";
      throw new Error("cannot send on non-open data channel");
    }

    this.channel.send(sendBuf);
    this.framesSent += 1;
    this.bytesSent += sendBuf.byteLength;
  }

  public sendFrame(frame: Uint8Array): Promise<void> {
    const task = this.sendQueue.then(
      () => this.sendFrameSerialized(frame),
      () => this.sendFrameSerialized(frame),
    );
    this.sendQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }
}

/**
 * Stripes frames across multiple parallel `SctpChannelPacer`s, always selecting
 * the open channel with the lowest current `bufferedAmount`.
 */
export class MultiChannelPacer {
  private readonly pacers: SctpChannelPacer[] = [];

  public addChannel(
    channel: DataChannelLike,
    options?: SctpChannelPacerOptions,
  ): SctpChannelPacer {
    const pacer = new SctpChannelPacer(channel, options);
    this.pacers.push(pacer);
    return pacer;
  }

  public getOpenChannelCount(): number {
    let count = 0;
    for (const p of this.pacers) {
      if (p.channel.readyState === "open") {
        count += 1;
      }
    }
    return count;
  }

  public getTotalBackpressureWaits(): number {
    let total = 0;
    for (const p of this.pacers) {
      total += p.getMetrics().backpressureWaits;
    }
    return total;
  }

  public async sendFrame(frame: Uint8Array): Promise<void> {
    let best: SctpChannelPacer | null = null;
    for (const p of this.pacers) {
      if (p.channel.readyState !== "open") {
        continue;
      }
      if (!best || p.channel.bufferedAmount < best.channel.bufferedAmount) {
        best = p;
      }
    }
    if (!best) {
      throw new Error("no open SCTP data channels available");
    }
    await best.sendFrame(frame);
  }
}
