declare module "ioredis" {
  export interface RedisOptions {
    tls?: Record<string, unknown>;
    maxRetriesPerRequest?: number | null;
    enableReadyCheck?: boolean;
    enableOfflineQueue?: boolean;
    connectTimeout?: number;
    [key: string]: unknown;
  }

  export interface ChainableCommander {
    incrby(key: string, value: number): this;
    decrby(key: string, value: number): this;
    expire(key: string, seconds: number): this;
    exec(): Promise<Array<[Error | null, unknown]> | null>;
  }

  export default class IORedis {
    constructor(url?: string, options?: RedisOptions);
    on(event: string, listener: (...args: unknown[]) => void): this;
    get(key: string): Promise<string | null>;
    set(key: string, value: string, ...args: Array<string | number>): Promise<string | null>;
    del(...keys: string[]): Promise<number>;
    incr(key: string): Promise<number>;
    incrby(key: string, value: number): Promise<number>;
    decrby(key: string, value: number): Promise<number>;
    expire(key: string, seconds: number): Promise<number>;
    ping(): Promise<string>;
    eval(
      script: string,
      numKeys: number,
      ...args: Array<string | number>
    ): Promise<unknown>;
    pipeline(): ChainableCommander;
    quit(): Promise<"OK">;
    disconnect(): void;
  }
}
