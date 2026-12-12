import { randomUUID } from 'node:crypto';
import { connect, JSONCodec, type ConnectionOptions, type NatsConnection } from 'nats';
import Logger from './util/logger.js';

/**
 * `command()` of the sandbox: runs one of PotatBotat's commands as the chatter whose code this
 * is. The bot sends a ticket with the code, the NATS subject of its process and an id that
 * stands for the chatter's message there; the call names only the ticket and the command line,
 * and the bot reads who calls, and where, from its own copy of that message.
 *
 * A worker asks the primary over IPC, and the primary holds the one NATS connection.
 */

/** What the bot sends next to the code, kept out of the sandbox. */
export interface CommandBridge {
  subject: string;
  ticket: string;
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

/** Longest command line a call sends, the bot has its own limit too. */
export const MAX_COMMAND_LENGTH = 2000;

/** The bridge of an eval request, undefined when there is none or it is not the bot's. */
export const parseBridge = (value: unknown): CommandBridge | undefined => {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const { subject, ticket } = value as Record<string, unknown>;
  if (typeof subject !== 'string' || !BRIDGE_SUBJECT.test(subject)) {
    return undefined;
  }

  if (typeof ticket !== 'string' || !TICKET.test(ticket)) {
    return undefined;
  }

  return { subject, ticket };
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
  public async call(bridge: CommandBridge, text: string): Promise<CommandAnswer> {
    if (!this.config) {
      return { error: 'Commands can not be called from this eval server.' };
    }

    try {
      const connection = await this.connect();
      const reply = await connection.request(
        bridge.subject,
        this.codec.encode({ ticket: bridge.ticket, text }),
        { timeout: this.timeout },
      );

      return toAnswer(this.codec.decode(reply.data) as BridgeReply);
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
  public call(bridge: CommandBridge, text: string): Promise<CommandAnswer> {
    const id = randomUUID();

    return new Promise((resolve) => {
      // past the primary's own NATS timeout, so its answer normally comes first
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ error: 'The command took too long to answer.' });
      }, this.timeout + 1000);

      this.pending.set(id, { resolve, timer });

      let sent = false;
      try {
        sent = this.send({
          type: 'PotatCommandRequest', id, bridge, text,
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
