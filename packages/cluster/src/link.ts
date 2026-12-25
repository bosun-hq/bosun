import { Redis } from "ioredis";

/** Redis could not confirm a command. The command may still have run. */
export class CoordinationError extends Error {
  constructor(message = "coordination service unavailable", options?: ErrorOptions) {
    super(message, options);
    this.name = "CoordinationError";
  }
}

type Argument = string | number;

/**
 * One command connection. Commands run in call order and fail at once while disconnected: a caller must decide what a
 * lost command means, so this never queues offline and never resends a command whose outcome is unknown.
 */
export class RedisLink {
  private readonly scripts = new Set<string>();

  constructor(readonly redis: Redis, private readonly prefix: string) {}

  static client(url: string, name: string): Redis {
    return new Redis(url, {
      lazyConnect: true,
      connectionName: name,
      connectTimeout: 3000,
      commandTimeout: 3000,
      enableOfflineQueue: false,
      autoResendUnfulfilledCommands: false,
      autoResubscribe: false,
      maxRetriesPerRequest: 0,
      retryStrategy: attempt => Math.min(50 * 2 ** Math.min(attempt, 5), 1000) * (0.5 + Math.random() / 2),
    });
  }

  key(...parts: string[]): string { return this.prefix + parts.join(":"); }

  async call<T = unknown>(command: string, ...args: Argument[]): Promise<T> {
    try { return await this.redis.call(command, ...args.map(String)) as T; }
    catch (error) { throw new CoordinationError(undefined, { cause: error }); }
  }

  /** Runs a Lua script. EVAL is used until this connection has seen the script, then EVALSHA. */
  async script<T = unknown>(script: Script, keys: string[], args: Argument[] = []): Promise<T> {
    const rest = [keys.length, ...keys, ...args].map(String);
    // Send the first use as EVAL so that pipelined calls stay in order without a round trip for SCRIPT LOAD.
    if (!this.scripts.has(script.sha)) {
      this.scripts.add(script.sha);
      try { return await this.redis.call("EVAL", script.body, ...rest) as T; }
      catch (error) {
        this.scripts.delete(script.sha);
        throw new CoordinationError(undefined, { cause: error });
      }
    }
    try { return await this.redis.call("EVALSHA", script.sha, ...rest) as T; }
    catch (error) {
      this.scripts.delete(script.sha);
      // NOSCRIPT proves that the script did not run, for example after a restart of Redis.
      if (error instanceof Error && error.message.startsWith("NOSCRIPT")) return this.script<T>(script, keys, args);
      throw new CoordinationError(undefined, { cause: error });
    }
  }

  forgetScripts() { this.scripts.clear(); }
}

export interface Script { body: string; sha: string }

export function lua(body: string): Script {
  return { body, sha: new Bun.CryptoHasher("sha1").update(body).digest("hex") };
}
