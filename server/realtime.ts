import type { Response } from 'express';

interface SseClient {
  id: string;
  res: Response;
  connectedAt: number;
}

class RealtimeGateway {
  private readonly orderChannels = new Map<string, Set<SseClient>>();
  private readonly opsClients = new Set<SseClient>();
  private clientSeq = 1;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  public start(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat();
    }, 15_000);
    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }
  }

  public stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const set of this.orderChannels.values()) {
      for (const client of set) {
        try {
          client.res.end();
        } catch {
          // ignore
        }
      }
    }
    this.orderChannels.clear();
    for (const client of this.opsClients) {
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    this.opsClients.clear();
  }

  public subscribeOrder(orderId: string, res: Response, initialPayload: unknown): () => void {
    this.configureSseHeaders(res);
    const client: SseClient = {
      id: `sse_ord_${this.clientSeq++}`,
      res,
      connectedAt: Date.now(),
    };

    let channel = this.orderChannels.get(orderId);
    if (!channel) {
      channel = new Set<SseClient>();
      this.orderChannels.set(orderId, channel);
    }
    channel.add(client);

    this.writeEvent(res, 'snapshot', initialPayload);

    const cleanup = () => {
      const ch = this.orderChannels.get(orderId);
      if (ch) {
        ch.delete(client);
        if (ch.size === 0) {
          this.orderChannels.delete(orderId);
        }
      }
    };

    res.on('close', cleanup);
    res.on('finish', cleanup);
    return cleanup;
  }

  public subscribeOps(res: Response, initialPayload: unknown): () => void {
    this.configureSseHeaders(res);
    const client: SseClient = {
      id: `sse_ops_${this.clientSeq++}`,
      res,
      connectedAt: Date.now(),
    };
    this.opsClients.add(client);
    this.writeEvent(res, 'snapshot', initialPayload);

    const cleanup = () => {
      this.opsClients.delete(client);
    };

    res.on('close', cleanup);
    res.on('finish', cleanup);
    return cleanup;
  }

  public publishOrderEvent(orderId: string, event: string, payload: unknown): void {
    const channel = this.orderChannels.get(orderId);
    if (!channel || channel.size === 0) return;
    for (const client of [...channel]) {
      try {
        this.writeEvent(client.res, event, payload);
      } catch {
        channel.delete(client);
      }
    }
    if (channel.size === 0) {
      this.orderChannels.delete(orderId);
    }
  }

  public publishOpsEvent(event: string, payload: unknown): void {
    if (this.opsClients.size === 0) return;
    for (const client of [...this.opsClients]) {
      try {
        this.writeEvent(client.res, event, payload);
      } catch {
        this.opsClients.delete(client);
      }
    }
  }

  public getStats(): { orderStreams: number; opsStreams: number } {
    let orderStreams = 0;
    for (const ch of this.orderChannels.values()) {
      orderStreams += ch.size;
    }
    return { orderStreams, opsStreams: this.opsClients.size };
  }

  private configureSseHeaders(res: Response): void {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }
  }

  private writeEvent(res: Response, event: string, data: unknown): void {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  }

  private sendHeartbeat(): void {
    const ping = `: keepalive ${Date.now()}\n\n`;
    for (const channel of this.orderChannels.values()) {
      for (const client of [...channel]) {
        try {
          client.res.write(ping);
        } catch {
          channel.delete(client);
        }
      }
    }
    for (const client of [...this.opsClients]) {
      try {
        client.res.write(ping);
      } catch {
        this.opsClients.delete(client);
      }
    }
  }
}

export const realtime = new RealtimeGateway();
