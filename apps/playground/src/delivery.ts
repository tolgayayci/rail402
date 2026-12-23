import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";

export interface DeliveryLimits {
  /** How long a finished answer may wait for its client to take it. */
  readonly writeTimeoutMs: number;
  /** Requests one connection may have waiting for their answers. */
  readonly maxPipelined: number;
}

export const DELIVERY_LIMITS: DeliveryLimits = { writeTimeoutMs: 60_000, maxPipelined: 16 };

/**
 * Bounds what a client that does not read its answers can hold: an answer not handed to the network
 * `writeTimeoutMs` after it was written, or more than `maxPipelined` requests waiting on one connection,
 * resets the connection. Node's own timeouts cover receiving a request only.
 */
export function limitDelivery(server: Server, limits: DeliveryLimits = DELIVERY_LIMITS): void {
  const waiting = new WeakMap<Socket, number>();
  const reset = (socket: Socket) => {
    try {
      socket.resetAndDestroy();
    } catch {
      socket.destroy();
    }
  };
  server.prependListener("request", (request: IncomingMessage, response: ServerResponse) => {
    const socket = request.socket;
    const count = (waiting.get(socket) ?? 0) + 1;
    waiting.set(socket, count);
    if (count > limits.maxPipelined) {
      reset(socket);
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    let done = false;
    const end = () => {
      clearTimeout(timer);
      if (done) return;
      done = true;
      waiting.set(socket, (waiting.get(socket) ?? 1) - 1);
    };
    // `prefinish`: the answer is complete; `finish`: the operating system has taken all of it.
    response.once("prefinish", () => {
      if (done) return;
      timer = setTimeout(() => {
        reset(socket);
      }, limits.writeTimeoutMs);
      timer.unref();
    });
    response.once("finish", end);
    response.once("close", end);
  });
}
