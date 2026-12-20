/**
 * Where a piece that arrived ahead of a hole waits: the bytes of the frame body as received (gzip). The index of the pieces lives
 * in SQLite, so a payload that is gone here (a flush, an eviction, a restart without persistence) only costs one resend.
 */

import { newRedisClient } from "../device-logins/refresh-keys.js";

/** The keys are cleanup only: correctness never depends on them expiring. */
export const PIECE_TTL_MS = 72 * 3_600_000;

export interface CaptureBuffer {
  /** False when the bytes could not be kept; the caller then indexes the piece without a payload. */
  put(key: string, bytes: Buffer): Promise<boolean>;
  /** Null when the key is gone or Redis cannot be read. */
  get(key: string): Promise<Buffer | null>;
  del(key: string): Promise<void>;
  close(): Promise<void>;
}

export const pieceKey = (deviceId: string, streamId: string, pieceId: string): string => `am:cap:${deviceId}:${streamId}:p:${pieceId}`;

export class MemoryCaptureBuffer implements CaptureBuffer {
  private readonly map = new Map<string, Buffer>();
  async put(key: string, bytes: Buffer): Promise<boolean> {
    this.map.set(key, bytes);
    return true;
  }
  async get(key: string): Promise<Buffer | null> {
    return this.map.get(key) ?? null;
  }
  async del(key: string): Promise<void> {
    this.map.delete(key);
  }
  async close(): Promise<void> {
    this.map.clear();
  }
}

/** The calls of ioredis that the buffer uses; `getBuffer` and a Buffer value keep the gzip bytes intact. */
export interface RedisBinary {
  set(key: string, value: Buffer, mode: "PX", ttl: number): Promise<unknown>;
  getBuffer(key: string): Promise<Buffer | null>;
  del(key: string): Promise<unknown>;
  quit(): Promise<unknown>;
  disconnect(): void;
}

export class RedisCaptureBuffer implements CaptureBuffer {
  constructor(private readonly client: RedisBinary, private readonly log: { warn(msg: string): void }) {}

  async put(key: string, bytes: Buffer): Promise<boolean> {
    try {
      await this.client.set(key, bytes, "PX", PIECE_TTL_MS);
      return true;
    } catch (err) {
      this.log.warn(`device-capture: buffer write failed err=${(err as Error).name}`);
      return false;
    }
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      return await this.client.getBuffer(key);
    } catch (err) {
      this.log.warn(`device-capture: buffer read failed err=${(err as Error).name}`);
      return null;
    }
  }

  async del(key: string): Promise<void> {
    await this.client.del(key).catch(() => undefined);
  }

  async close(): Promise<void> {
    await this.client.quit().catch(() => this.client.disconnect());
  }
}

/** Connects with the options of the device logins' Redis. Throws when Redis cannot be reached at start. */
export async function createRedisCaptureBuffer(url: string, log: { warn(msg: string): void }): Promise<RedisCaptureBuffer> {
  const { client, started } = await newRedisClient(url, log);
  try {
    await client.connect();
  } catch (err) {
    client.disconnect();
    throw err;
  }
  started();
  return new RedisCaptureBuffer(client as unknown as RedisBinary, log);
}
