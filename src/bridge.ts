import {
  createHmac, randomBytes, randomUUID, timingSafeEqual,
} from 'node:crypto';
import { connect, JSONCodec, type ConnectionOptions, type NatsConnection } from 'nats';
import Logger from './util/logger.js';

/**
 * `command()` of the sandbox: runs one of PotatBotat's commands as the chatter whose code this
 * is. The bot sends a ticket with the code, the NATS subject of its process and an id that
 * stands for the chatter's message there; the call names only the ticket and the command line,
 * and the bot reads who calls, and where, from its own copy of that message.
 *
 * The bus is not trusted: the ticket's key comes with the code and never goes over NATS. A
 * call is signed with it and a nonce used once, the answer signed back, and an answer that is
 * not signed is only ever taken as an error.
 *
 * A worker asks the primary over IPC, and the primary holds the one NATS connection.
 */

/** What the bot sends next to the code, kept out of the sandbox. */
export interface CommandBridge {
  subject: string;
  ticket: string;
  /** Signs a call and its answer, hex. */
  key: string;
}

/** What a call comes to inside the sandbox, which throws the error itself. */
export type CommandAnswer = { text: string } | { error: string };

export interface NatsConfig {
  host?: string;
  port?: number;
  token?: string;
  user?: string;
  pass?: string;
}

/** The bot's own subjects for this, never another one on the bus. */
const BRIDGE_SUBJECT = /^potatbotat\.eval-bridge\.[A-Za-z0-9-]{1,64}$/;
const TICKET = /^[A-Za-z0-9-]{16,64}$/;
const KEY = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{64}$/;

const SIGNED = {
  REQUEST: 'potat-eval-bridge.v1.request',
  REPLY: 'potat-eval-bridge.v1.reply',
} as const;

/** Commands one run may call and how many at once, the bot holds a run to the same. */
export const CALL_LIMITS = { calls: 10, concurrent: 3 } as const;

/** Longest command line a call sends, the bot has its own limit too. */
export const MAX_COMMAND_LENGTH = 2000;

/** The bridge of an eval request, undefined when there is none or it is not the bot's. */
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

/**
 * The line a chatter would type for `command(name, ...args)`: `command('weather', 'New York')`
 * and `command('weather New York')` are the same call. Numbers and booleans are written out and
 * arrays spread, anything else is a mistake worth telling.
 */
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

/** The bot's answer, the shape of `POST /execute`'s. */
interface BridgeReply {
  found?: boolean;
  res?: { text?: string | null; error?: string | null } | null;
  error?: string | null;
}

/** The bot's answer as text, or what went wrong. */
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

/** A call as the bot checks it. */
export const signedRequest = (bridge: CommandBridge, text: string, nonce = randomBytes(16).toString('base64url')) => ({
  ticket: bridge.ticket,
  nonce,
  text,
  signature: sign(bridge.key, SIGNED.REQUEST, bridge.ticket, nonce, text),
});

/**
 * The bot's answer, taken as a command's text only when it is signed for this call. An
 * unsigned one, a refusal before the bot knew the ticket, is only ever an error.
 */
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

/** The primary's side: asks the bot over NATS. */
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
  /** Milliseconds the call may wait, what its run has left. */
  timeout: number;
}

export interface CommandResponseMessage {
  type: 'PotatCommandResponse';
  id: string;
  answer: CommandAnswer;
}

/** Whether the message went out, `process.send` itself answers false for a busy channel too. */
const sendToPrimary = (message: CommandRequestMessage): boolean => {
  if (!process.send || !process.connected) {
    return false;
  }

  process.send(message);

  return true;
};

/** Time a call needs at least, less than this left in its run and it is not sent. */
const MIN_CALL_TIME = 1000;

/**
 * One run's calls: no more than the bot takes, so the rest never leave the worker, and none
 * waiting past the run's own time, which would end the run as an eval server error.
 */
export class CallLimiter {
  private calls = 0;
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  /** @param deadline - when the run's time is up, in Date.now() milliseconds */
  public constructor(private readonly deadline: number) {}

  /** Runs `call` in a free slot with the time the run has left, or answers why it may not run. */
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

/** A worker's side: asks the primary, which holds the NATS connection. */
export class WorkerBridge {
  private readonly pending = new Map<string, { resolve: (answer: CommandAnswer) => void; timer: NodeJS.Timeout }>();

  public constructor(
    private readonly timeout: number,
    private readonly send: (message: CommandRequestMessage) => boolean = sendToPrimary,
  ) {}

  /** For the worker's `process.on('message')`, one listener for every call. */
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
