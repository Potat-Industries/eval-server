import {
  createHmac, randomBytes, randomUUID, timingSafeEqual,
} from 'node:crypto';
import { connect, JSONCodec, type ConnectionOptions, type NatsConnection } from 'nats';
import Logger from './util/logger.js';

// NATS is untrusted: the key never crosses it, and an unsigned answer is only ever an error.

/** Kept out of the sandbox. */
export interface CommandBridge {
  subject: string;
  ticket: string;
  key: string;
}

export type CommandAnswer = { text: string } | { error: string };

export interface NatsConfig {
  host?: string;
  port?: number;
  token?: string;
  user?: string;
  pass?: string;
}

/** Only the bot's own subjects, never another one on the bus. */
const BRIDGE_SUBJECT = /^potatbotat\.eval-bridge\.[A-Za-z0-9-]{1,64}$/;
const TICKET = /^[A-Za-z0-9-]{16,64}$/;
const KEY = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{64}$/;

const SIGNED = {
  REQUEST: 'potat-eval-bridge.v1.request',
  REPLY: 'potat-eval-bridge.v1.reply',
} as const;

/** Matches the bot's own per-run limits. */
export const CALL_LIMITS = { calls: 10, concurrent: 3 } as const;

export const MAX_COMMAND_LENGTH = 2000;

export const parseBridge = (value: unknown): CommandBridge | undefined => {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const { subject, ticket, key } = value as Record<string, unknown>;
  if (typeof subject !== 'string' || !BRIDGE_SUBJECT.test(subject)) {
    return undefined;
  }

  if (typeof ticket !== 'string' || !TICKET.test(ticket)) {
    return undefined;
  }

  if (typeof key !== 'string' || !KEY.test(key)) {
    return undefined;
  }

  return { subject, ticket, key };
};

const word = (value: unknown): string | undefined => {
  if (typeof value === 'string') {
    return value;
  }

  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }

  return undefined;
};

/** `command('weather', 'New York')` and `command('weather New York')` are the same call. */
export const commandLine = (name: unknown, args: unknown[]): { text: string } | { error: string } => {
  if (typeof name !== 'string' || !name.trim()) {
    return { error: 'command() needs the name of a command, e.g. command(\'weather\', \'Berlin\').' };
  }

  const words = [name.trim()];
  for (const arg of args.flat()) {
    if (arg === undefined || arg === null) {
      continue;
    }

    const text = word(arg);
    if (text === undefined) {
      return { error: `command() takes text and numbers as arguments, not ${Array.isArray(arg) ? 'nested arrays' : typeof arg}.` };
    }

    if (text) {
      words.push(text);
    }
  }

  const text = words.join(' ');
  if (text.length > MAX_COMMAND_LENGTH) {
    return { error: `A command call must be at most ${MAX_COMMAND_LENGTH} characters.` };
  }

  return { text };
};

/** Same shape as `POST /execute`'s answer. */
interface BridgeReply {
  found?: boolean;
  res?: { text?: string | null; error?: string | null } | null;
  error?: string | null;
}

export const toAnswer = (reply: BridgeReply | undefined): CommandAnswer => {
  if (!reply || typeof reply !== 'object') {
    return { error: 'The bot gave no answer.' };
  }

  if (typeof reply.error === 'string' && reply.error) {
    return { error: reply.error };
  }

  if (typeof reply.res?.error === 'string' && reply.res.error) {
    return { error: reply.res.error };
  }

  if (!reply.found || !reply.res) {
    return { error: 'The command did not answer.' };
  }

  return { text: typeof reply.res.text === 'string' ? reply.res.text : '' };
};

const sign = (key: string, ...parts: string[]): string => (
  createHmac('sha256', Buffer.from(key, 'hex')).update(parts.join('\n')).digest('hex')
);

export const signedRequest = (bridge: CommandBridge, text: string, nonce = randomBytes(16).toString('base64url')) => ({
  ticket: bridge.ticket,
  nonce,
  text,
  signature: sign(bridge.key, SIGNED.REQUEST, bridge.ticket, nonce, text),
});

/** An unsigned answer is a refusal from before the bot knew the ticket, so only an error. */
export const readReply = (bridge: CommandBridge, nonce: string, reply: unknown): CommandAnswer => {
  const { body, signature } = (reply ?? {}) as { body?: unknown; signature?: unknown };
  if (typeof body !== 'string') {
    return { error: 'The bot gave no answer.' };
  }

  let parsed: BridgeReply | undefined;
  try {
    parsed = JSON.parse(body) as BridgeReply;
  } catch {
    return { error: 'The bot gave no answer.' };
  }

  const expected = sign(bridge.key, SIGNED.REPLY, nonce, body);
  const signed = typeof signature === 'string' &&
    SIGNATURE.test(signature) &&
    timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(signature, 'hex'));
  if (signed) {
    return toAnswer(parsed);
  }

  const error = typeof parsed?.error === 'string' && parsed.error ? parsed.error : undefined;

  return { error: error ?? 'The bot\'s answer could not be verified.' };
};

const natsOptions = (config: NatsConfig): ConnectionOptions => {
  const options: ConnectionOptions = {
    servers: `${config.host || 'localhost'}:${config.port || 4222}`,
    name: 'eval-server',
    maxReconnectAttempts: -1,
  };

  if (config.token) {
    options.token = config.token;
  } else if (config.user) {
    options.user = config.user;
    options.pass = config.pass ?? '';
  }

  return options;
};

/** Primary only, it holds the one NATS connection. */
export class BridgeClient {
  private connection: Promise<NatsConnection> | undefined;

  private readonly codec = JSONCodec<unknown>();

  public constructor(
    private readonly config: NatsConfig | undefined,
    private readonly timeout: number,
  ) {}

  public get enabled(): boolean {
    return Boolean(this.config);
  }

  private connect(): Promise<NatsConnection> {
    if (!this.config) {
      return Promise.reject(new Error('NATS is not configured'));
    }

    this.connection ??= connect(natsOptions(this.config)).then((connection) => {
      Logger.debug('Command bridge connected to NATS');
      connection.closed().then(() => {
        this.connection = undefined;
      });

      return connection;
    }).catch((e: unknown) => {
      this.connection = undefined;
      throw e;
    });

    return this.connection;
  }

  /** Never rejects, the sandbox throws the error itself. */
  public async call(bridge: CommandBridge, text: string, timeout = this.timeout): Promise<CommandAnswer> {
    if (!this.config) {
      return { error: 'Commands can not be called from this eval server.' };
    }

    try {
      const connection = await this.connect();
      const request = signedRequest(bridge, text);
      const reply = await connection.request(
        bridge.subject,
        this.codec.encode(request),
        { timeout: Math.max(1, Math.min(timeout, this.timeout)) },
      );

      return readReply(bridge, request.nonce, this.codec.decode(reply.data));
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (code === '503') {
        return { error: 'The bot is not answering commands right now.' };
      }

      if (code === 'TIMEOUT') {
        return { error: 'The command took too long to answer.' };
      }

      Logger.warn(`Command bridge request failed: ${(e as Error)?.message}`);

      return { error: 'The command could not be reached.' };
    }
  }
}

export interface CommandRequestMessage {
  type: 'PotatCommandRequest';
  id: string;
  bridge: CommandBridge;
  text: string;
  /** Milliseconds left in the run. */
  timeout: number;
}

export interface CommandResponseMessage {
  type: 'PotatCommandResponse';
  id: string;
  answer: CommandAnswer;
}

/** `process.send` also returns false for a busy channel, so its result is not used. */
const sendToPrimary = (message: CommandRequestMessage): boolean => {
  if (!process.send || !process.connected) {
    return false;
  }

  process.send(message);

  return true;
};

const MIN_CALL_TIME = 1000;

/** A call waiting past the run's time would end the run as an eval server error. */
export class CallLimiter {
  private calls = 0;
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  /** `deadline` is in Date.now() milliseconds. */
  public constructor(private readonly deadline: number) {}

  public async run(call: (timeout: number) => Promise<CommandAnswer>): Promise<CommandAnswer> {
    if (this.calls >= CALL_LIMITS.calls) {
      return { error: `JavaScript can call at most ${CALL_LIMITS.calls} commands per run.` };
    }

    this.calls++;
    while (this.running >= CALL_LIMITS.concurrent) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }

    this.running++;
    try {
      const left = this.deadline - Date.now();
      if (left < MIN_CALL_TIME) {
        return { error: 'Not enough time left in this run to call a command.' };
      }

      return await call(left);
    } finally {
      this.running--;
      this.waiting.shift()?.();
    }
  }
}

/** Worker side, asks the primary over IPC. */
export class WorkerBridge {
  private readonly pending = new Map<string, { resolve: (answer: CommandAnswer) => void; timer: NodeJS.Timeout }>();

  public constructor(
    private readonly timeout: number,
    private readonly send: (message: CommandRequestMessage) => boolean = sendToPrimary,
  ) {}

  /** One `process.on('message')` listener serves every call. */
  public receive(message: unknown): void {
    const response = message as Partial<CommandResponseMessage> | undefined;
    if (response?.type !== 'PotatCommandResponse' || typeof response.id !== 'string') {
      return;
    }

    const waiting = this.pending.get(response.id);
    if (!waiting) {
      return;
    }

    this.pending.delete(response.id);
    clearTimeout(waiting.timer);
    waiting.resolve(response.answer ?? { error: 'The bot gave no answer.' });
  }

  /** Never rejects, the sandbox throws the error itself. */
  public call(bridge: CommandBridge, text: string, timeout = this.timeout): Promise<CommandAnswer> {
    const id = randomUUID();
    const wait = Math.min(timeout, this.timeout);

    return new Promise((resolve) => {
      // past the primary's own NATS timeout, so its answer normally comes first
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ error: 'The command took too long to answer.' });
      }, wait + 1000);

      this.pending.set(id, { resolve, timer });

      let sent = false;
      try {
        sent = this.send({
          type: 'PotatCommandRequest', id, bridge, text, timeout: wait,
        });
      } catch {
        sent = false;
      }

      if (!sent) {
        this.pending.delete(id);
        clearTimeout(timer);
        resolve({ error: 'The command could not be reached.' });
      }
    });
  }

  public get waiting(): number {
    return this.pending.size;
  }
}
