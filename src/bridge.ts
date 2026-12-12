import { randomUUID } from 'node:crypto';

export type CommandAnswer = { text: string } | { error: string };

/** Sends one call to the bot that sent the run, over its own socket. */
export type CommandCall = (text: string, timeout: number) => Promise<CommandAnswer>;

/** Matches the bot's own per-run limits. */
export const CALL_LIMITS = { calls: 10, concurrent: 3 } as const;

export const MAX_COMMAND_LENGTH = 2000;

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

/** Primary only: the runs a worker may call commands for, each tied to its socket client. */
export class RunRoutes {
  private readonly runs = new Map<string, CommandCall>();

  public open(call: CommandCall): string {
    const run = randomUUID();
    this.runs.set(run, call);

    return run;
  }

  public close(run: string): void {
    this.runs.delete(run);
  }

  /** Never rejects. */
  public async call(run: string, text: string, timeout: number): Promise<CommandAnswer> {
    const call = this.runs.get(run);
    if (!call) {
      return { error: 'This JavaScript already finished, a command it calls must be awaited.' };
    }

    try {
      return await call(text, timeout);
    } catch {
      return { error: 'The command could not be reached.' };
    }
  }

  public get size(): number {
    return this.runs.size;
  }
}

export interface CommandRequestMessage {
  type: 'PotatCommandRequest';
  id: string;
  run: string;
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
  public call(run: string, text: string, timeout = this.timeout): Promise<CommandAnswer> {
    const id = randomUUID();
    const wait = Math.min(timeout, this.timeout);

    return new Promise((resolve) => {
      // past the primary's own timeout, so its answer normally comes first
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ error: 'The command took too long to answer.' });
      }, wait + 1000);

      this.pending.set(id, { resolve, timer });

      let sent = false;
      try {
        sent = this.send({
          type: 'PotatCommandRequest', id, run, text, timeout: wait,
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
