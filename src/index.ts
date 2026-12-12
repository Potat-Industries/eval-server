import os from 'node:os';
import Cluster from 'node:cluster';
import { Agent, fetch, Pool } from 'undici';
import dns from 'dns';
import ip from 'ip';
import { Utils } from './util/sandbox-utils.js';
import { EvalSocket, EvalResponse, EvalServer } from './server/index.js';
import { PotatWorkersPool } from './workers/index.js';
import {
  BridgeClient,
  CallLimiter,
  commandLine,
  parseBridge,
  WorkerBridge,
  type CommandAnswer,
  type CommandBridge,
  type CommandRequestMessage,
  type NatsConfig,
} from './bridge.js';
import Logger from './util/logger.js';
import { store } from './store/store.js';
import config from '../config.json' with { type: 'json' };


import pkg, { Copy } from 'isolated-vm';
const { ExternalCopy, Isolate, Reference } = pkg;

export interface Config {
  port: number;
  auth: string;
  queueSize: number;

  fetchTimeout: number;
  fetchMaxResponseLength: number;
  maxFetchConcurrency: number;

  /** Where `redirect()` posts the URL to shorten. */
  redirectEndpoint: string;

  workersTimeOut: number;

  vmMemoryLimit: number;
  vmTimeout: number;

  maxChildProcessCount: number;

  redisHost: string;
  redisPort: number;

  /** The bus `command()` asks PotatBotat on, the sandbox has no `command()` without it. */
  nats?: NatsConfig;
  /** How long `command()` waits for the bot. */
  commandTimeout: number;
}

const defaultConfig: Partial<Config> = {
  fetchTimeout: 15000,
  fetchMaxResponseLength: 10000,
  maxFetchConcurrency: 5,
  redirectEndpoint: 'https://api.potat.app/redirect',
  queueSize: 20,

  workersTimeOut: 6e5,

  vmMemoryLimit: 32,
  vmTimeout: 14000,

  maxChildProcessCount: os.availableParallelism(),

  commandTimeout: 10000,
};

/** Tells the Potat API that a request is the eval server's own, not a command's `fetch`. */
const EVAL_USER_AGENT = 'PotatEval (eval-server; sandbox redirect) - https://github.com/RyanPotat/eval-server/';

interface Waiter {
  code: string;
  msg: any;
  bridge: CommandBridge | undefined;
  /** When the primary handed the run to the pool, its timeout counts from then. */
  dispatchedAt: number;
  resolve: (value: any) => void;
  reject: (reason: any) => void;
}

interface EvalPotatData {
  parent?: EvalPotatData;
  user: Record<string, any> | undefined;
  channel: Record<string, any> | undefined;
  id: string;
  timestamp: number;
  platform: string;
  isSilent: boolean;
  emotes: Array<MessageFragmentEmote>;
  fragments: Array<MessageFragment>;
};

interface MessageFragment {
  readonly text: string;
  readonly flag?: string;
  readonly value?: 'boolean' |
     'string' |
     'platform' |
     'number' |
     '+int' |
     '-int' |
     '+number' |
     '-number' |
     'regex';
  readonly emote?: MessageFragmentEmote;
  readonly mention?: Mention;
  readonly link?: URL;
  readonly translatable: boolean;
}

interface Mention {
  readonly name: string;
  readonly id: string;
  readonly type: 'user' | 'role' | 'everyone' | 'here';
}

interface MessageFragmentEmote {
  readonly id: string;
  readonly name: string;
  readonly alias?: string;
  readonly url?: string;
}

export class Evaluator {
  private queue: Waiter[] = [];
  private processing: boolean = false;
  private concurrencyCounter: number = 0;
  
  private readonly pool: PotatWorkersPool<typeof this.add>;
  private readonly config: Config;
  /** A worker's way to the primary's NATS connection, for `command()`. */
  private readonly commands: WorkerBridge | undefined;
  private readonly permissions = {
    command: 1 << 1,
    c: 1 << 1,
    user: 1 << 2,
    u: 1 << 2,
    channel: 1 << 3,
    ch: 1 << 3,
  };

  public constructor(configuration: Config) {
    this.config = configuration;

    if (Cluster.isPrimary) {
      this.startServer();

      const bridge = new BridgeClient(this.config.nats, this.config.commandTimeout);
      Cluster.on('message', async (worker, message: Partial<CommandRequestMessage>) => {
        if (message?.type !== 'PotatCommandRequest' || typeof message.id !== 'string') {
          return;
        }

        const target = parseBridge(message.bridge);
        const answer: CommandAnswer = target && typeof message.text === 'string'
          ? await bridge.call(target, message.text, typeof message.timeout === 'number' ? message.timeout : undefined)
          : { error: 'Malformed command request.' };

        if (worker.isConnected()) {
          worker.send({ type: 'PotatCommandResponse', id: message.id, answer });
        }
      });
    } else {
      this.commands = new WorkerBridge(this.config.commandTimeout);
      process.on('message', (message) => this.commands?.receive(message));
    }
    
    const size = Math.max(1, this.config.maxChildProcessCount);
    this.pool = new PotatWorkersPool(this.add.bind(this), size, {
      maxQueueSizePerWorker: this.config.queueSize,
      workerTimeOut: this.config.workersTimeOut,
      workerExecutionTimeout: this.config.vmTimeout,
    });
  }

  private async startServer() {
    const httpServer = new EvalServer(this.config.auth, this.handleEvalRequests.bind(this));

    const server = httpServer.listen(this.config.port, () => {
      Logger.debug(`Server listening on port ${this.config.port}`);
    });

    new EvalSocket(server, this.config.auth, this.handleEvalRequests.bind(this));
  }

  private async handleEvalRequests(code: string, msg: any, bridge?: unknown): Promise<EvalResponse> {
    const start = performance.now();
    const duration = () => parseFloat((performance.now() - start).toFixed(4));

    if (typeof code !== 'string' || !code.trim()) {
      Logger.error(`Invalid code supplied: ${code}`);
      return {
        statusCode: 400,
        data: [],
        duration: duration(),
        errors: [{
          message: typeof code !== 'string' ? 'Invalid code' : 'Missing code',
        }],
      };
    }

    Logger.debug(
      `Evaluating code: ${code.length > 30 ? code.slice(0, 30) + '...' : code}`,
    );

    if (!code || typeof code !== 'string') {
      Logger.error(`Invalid code supplied: ${code}`);
      return {
        statusCode: 400,
        data: [],
        duration: duration(),
        errors: [{
          message: typeof code !== 'string' ? 'Invalid code' : 'Missing code',
        }],
      };
    }

    if (msg && typeof msg !== 'object') {
      Logger.error(`Invalid message supplied: ${msg}`);
      return {
        statusCode: 400,
        data: [],
        duration: duration(),
        errors: [{ message: 'Invalid message' }],
      };
    }

    try {
      // commands only reach the bot with NATS set up, the sandbox says so otherwise
      const commands = this.config.nats ? parseBridge(bridge) : undefined;
      const result = await this.pool.add(code, msg, commands, Date.now());

      return {
        statusCode: 200,
        duration: duration(),
        data: [String(result)],
        errors: [],
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);

      Logger.error(`Error evaluating code: ${message}`);
      return {
        statusCode: 500,
        data: [],
        duration: duration(),
        errors: [{ message: message || 'Internal server error' }],
      };
    }
  }

  private async add(code: string, msg: any, bridge?: CommandBridge, dispatchedAt = Date.now()): Promise<string> {
    return new Promise((resolve, reject) => {
      this.queue.push({
        code, msg, bridge, dispatchedAt, resolve, reject,
      } as Waiter);
      this.process();
    });
  }

  private async process() {
    if (this.processing) {
      return;
    }

    this.processing = true;

    while (this.queue.length) {
      const next = this.queue.shift();
      if (!next) {
        continue;
      }

      const {
        code, msg, bridge, dispatchedAt, resolve, reject,
      } = next as Waiter;
      await this.eval(code, msg, bridge, dispatchedAt).then(resolve).catch(reject);
    }

    this.processing = false;
  }

  private filterMessage(msg: Record<string, any>): EvalPotatData {
    delete msg?.channel?.commands;
    delete msg?.command?.description;
    delete msg?.channel?.blocks;

    const potatData: EvalPotatData = {
      user: msg?.user,
      channel: msg?.channel,
      id: `${msg?.id ?? ''}`,
      timestamp: msg?.timestamp ?? Date.now(),
      isSilent: !!msg?.command?.silent,
      platform: msg?.platform ?? 'PotatEval',
      emotes: msg?.emotes ?? [],
      fragments: msg?.fragments ?? [],
    };

    if (msg.parent) {
      potatData.parent = this.filterMessage(msg.parent);
    }

    return potatData;
  }

  private makePotatDataHeaders(potatData: EvalPotatData | undefined, id=0): Record<string, any> | undefined {
    if (!potatData) {
      return;
    }

    const {parent, ...msg} = potatData;

    const name = 'x-potat-data' + (id ? '-' + id : '');
    const value = encodeURIComponent(JSON.stringify(msg));

    return {
      ...this.makePotatDataHeaders(parent, id + 1),
      [name]: value,
    };
  }

  /**
   * `command()` of the sandbox. Answers the command's text or why there is none and never
   * rejects, the sandbox throws the error itself.
   */
  private async commandImplement(
    bridge: CommandBridge | undefined,
    limiter: CallLimiter,
    name: unknown,
    ...args: unknown[]
  ): Promise<Copy<CommandAnswer>> {
    const answer = async (): Promise<CommandAnswer> => {
      if (!this.config.nats || !this.commands) {
        return { error: 'This eval server can not call commands.' };
      }

      if (!bridge) {
        return { error: 'Commands can only be called from PotatBotat\'s js command.' };
      }

      const line = commandLine(name, args);
      if ('error' in line) {
        return line;
      }

      const commands = this.commands;

      return limiter.run((timeout) => commands.call(bridge, line.text, timeout));
    };

    return new ExternalCopy(await answer()).copyInto();
  }

  private async eval(
    code: string,
    msg?: Record<string, any>,
    bridge?: CommandBridge,
    dispatchedAt = Date.now(),
  ): Promise<string | null> {
    return new Promise(async (resolve, reject) => {
      const isolate = new Isolate({
        memoryLimit: 8,
        onCatastrophicError: (e) => reject(e),
      });

      try {
        const context = await isolate.createContext();
        const jail = context.global;

        await Promise.all([
          jail.set('global', jail.derefInto()),
          jail.set('msg', new ExternalCopy(msg ?? {}).copyInto()),
          jail.set('permissions', new ExternalCopy(this.permissions).copyInto()),
        ]);

        const prelude = `
          'use strict';

          const toString = (value) => {
            if (typeof value === 'string') {
              return value;
            }
            if (value instanceof Error) {
              return value.constructor.name.concat(': ', value.message);
            }
            if (value instanceof Promise) {
              return value.then(toString);
            }
            if (Array.isArray(value)) {
              return value.map(toString).join(', ');
            }

            return JSON.stringify(value);
          };
        `;

        const potatData: EvalPotatData = msg ? this.filterMessage(msg) : {} as EvalPotatData;
        // a command call waits no longer than the run has left, short of the pool's timeout,
        // which counts from when the run was handed over and not from when its turn came
        const limiter = new CallLimiter(dispatchedAt + this.config.vmTimeout - 1500);

        await context.evalClosure(
          `
          const __getKey = (flags, msg) => {
            if (!flags || typeof flags !== 'number') {
              return \`user:\${msg.user.id}:channel:\${msg.channel.id}\`;
            }
            
            const segments = [];
            if (flags & $4.user) {
              if (!msg.user.id) {
                throw new Error("userID is required for user scope");
              }
              segments.push('user', msg.user.id);
            }

            if (flags & $4.command) {
              const customCommandId = msg.parent?.command?.row?.command_id;

              if (customCommandId == null) {
                throw new Error("commandID is required for command scope");
              }

              segments.push('command', customCommandId);
            }

            if (flags & $4.channel) {
              if (!msg.channel.id) {
                throw new Error("channelID is required for channel scope");
              }
              segments.push('channel', msg.channel.id);
            }

            return segments.join(':');
          }

          global.store = {
            get: (key, flag) => $0.apply(
              undefined, 
              [__getKey(flag, $3), key], 
              { result: { promise: true, copy: true } }
            ),
            set: (key, data, flag, ex) => $1.apply(
              undefined, 
              [__getKey(flag, $3), key, typeof data === 'object' ? JSON.stringify(data) : data, ex], 
              { result: { promise: true, copy: true } }
            ),
            del: (key, flag) => $2.apply(
              undefined, 
              [__getKey(flag, $3), key], 
              { result: { promise: true } }
            ),
            delall: (flag) => $9.apply(
              undefined,
              [__getKey(flag, $3)], 
              { result: { promise: true } }
            ),
            len: (key, flag) => $6.apply(
              undefined,
              [__getKey(flag, $3), key], 
              { result: { promise: true } }
            ),
            ex: (key, seconds, flag) => $7.apply(
              undefined,
              [__getKey(flag, $3), key, seconds],
              { result: { promise: true } }
            ),
          };
        
          // Aliases
          store.g = store.get;
          store.s = store.set;
          store.d = store.del;
          store.da = store.delall;
          store.l = store.len;
          global.s = store;
          global.p = permissions;

          Object.freeze(global.store);
          Object.freeze(global.p);

          global.fetch = (url, options) => $5.apply(undefined, [url, options], {
            arguments: { copy: true },
            promise: true,
            result: { copy: true, promise: true }
          });

          Object.freeze(global.fetch);

          // the host answers { url } or { error } and never rejects: a promise that is already
          // rejected when it is handed over takes the worker down
          global.redirect = async (url) => {
            const answer = await $10.apply(undefined, [url], {
              arguments: { copy: true },
              result: { promise: true, copy: true }
            });

            if (typeof answer?.url !== 'string') {
              throw new Error(answer?.error ?? 'URL shortener did not return a URL.');
            }

            return answer.url;
          };

          Object.freeze(global.redirect);

          // runs one of the bot's commands as the chatter and answers its text; the host
          // answers { text } or { error } and never rejects, so the error is thrown here
          global.command = async (name, ...args) => {
            const answer = await $8.apply(undefined, [name, ...args], {
              arguments: { copy: true },
              result: { promise: true, copy: true }
            });

            if (typeof answer?.text !== 'string') {
              throw new Error(answer?.error ?? 'The command did not answer.');
            }

            return answer.text;
          };
          global.c = global.command;

          Object.freeze(global.command);

          // Tomfoolery
          global.process = {
            exit: (code) => { throw new Error('Exiting process forcibly.'); },
          }
          `,
          [
            new Reference(store.get),                                       // $0
            new Reference(store.set),                                       // $1
            new Reference(store.del),                                       // $2
            new ExternalCopy(msg).copyInto(),                               // $3
            new ExternalCopy(this.permissions).copyInto(),                  // $4
            new Reference(this.fetchImplement.bind(this, potatData)),       // $5
            new Reference(store.len),                                       // $6
            new Reference(store.ex),                                        // $7
            new Reference(this.commandImplement.bind(this, bridge, limiter)),  // $8
            new Reference(store.delall),                                    // $9
            new Reference(this.redirectImplement.bind(this)),               // $10
          ],
        );

        await Utils.inject(jail);

        if (/return|await/.test(code)) {
          // on lines of its own, so a comment on the last line does not take the closing with it
          code = prelude + `toString((async function evaluate() {\n${code}\n})());`;

          await context.evalClosure(
            `
            evaluate = function() {
              return $0.apply(undefined, [], { result: { promise: true } })
            }`,
            [],
            { arguments: { reference: true } },
          );
        } else {
          // as a JSON string, which is a string literal that also holds line breaks
          code = prelude + `toString(eval(${JSON.stringify(code)}))`;
        }

        const result = await context.eval(code, { 
          timeout: this.config.vmTimeout + 1e3, 
          promise: true,
        });

        this.concurrencyCounter = 0;

        return resolve(String(result).slice(0, this.config.fetchMaxResponseLength));
      } catch (e) {
        Logger.error(`Error evaluating code: ${(e as Error).stack}`);
        resolve('🚫 ' + (e as Error).constructor.name + ': ' + (e as Error).message);
      } finally {
        if (!isolate.isDisposed) {
          isolate.dispose();
        }
      }
    });
  }

  private async fetchImplement(potatData: EvalPotatData, url: string, options: Record<string, any>): Promise<Copy<any>> {
    this.concurrencyCounter++;

    try {
      if (this.concurrencyCounter > this.config.maxFetchConcurrency) {
        return new ExternalCopy({
          body: 'Too many requests.',
          status: 429,
        }).copyInto();
      }

      const res = await fetch(url, {
        ...options ?? {},
        signal: this.timeout(),
        dispatcher: new Agent({
          connect: {
            lookup: this.dnsLookup.bind(this),
          },
          factory: this.dispatcherFactory.bind(this),
        }),
        headers: {
          ...options?.headers ?? {},
          'User-Agent': 'Sandbox Unsafe JavaScript Execution Environment - https://github.com/RyanPotat/eval-server/',
          ...(options?.withDataHeaders || url.startsWith('https://fun.joet.me') ? this.makePotatDataHeaders(potatData) : {}),
        },
      });

      return new ExternalCopy({
        body: await this.parseBlob(await res.blob()), status: res.status,
      }).copyInto();
    } catch (e) {
      // Promise aborted by timeout.
      if ((e as Error).constructor.name === 'DOMException') {
        Logger.warn(`Evaluation request timed out: ${(e as Error).message}`);

        return new ExternalCopy({
          body: 'Request timed out.',
          status: 408,
        }).copyInto();
      }
      Logger.warn(`Evaluation api request failed: ${(e as Error).message}`);

      return new ExternalCopy({
        body: `Request failed - ${(e as Error).constructor.name}: ${(e as Error).cause ?? (e as Error).message}`,
        status: 400,
      }).copyInto();
    } finally {
      this.concurrencyCounter--;
    }
  }

  /**
   * `redirect(url)` of the sandbox: shortens a URL with the Potat API. It runs out here and not
   * on the sandbox's `fetch`, so the request names the eval server in its User-Agent.
   *
   * Answers the short URL or why there is none, and never rejects: the sandbox throws the error
   * itself (a promise that is already rejected when the isolate gets it kills the worker).
   */
  private async redirectImplement(url: unknown): Promise<Copy<{ url: string } | { error: string }>> {
    const failed = (error: string) => new ExternalCopy({ error }).copyInto();

    if (typeof url !== 'string' || !url.trim()) {
      return failed('redirect() needs a URL to shorten.');
    }

    this.concurrencyCounter++;

    try {
      if (this.concurrencyCounter > this.config.maxFetchConcurrency) {
        return failed('Too many requests.');
      }

      const res = await fetch(this.config.redirectEndpoint, {
        method: 'POST',
        signal: this.timeout(),
        headers: {
          accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': EVAL_USER_AGENT,
        },
        body: JSON.stringify({ url: url.trim() }),
      });

      const body = await this.parseBlob(await res.blob()) as any;
      const shortUrl = body?.data?.[0]?.url;

      if (typeof shortUrl !== 'string' || !shortUrl) {
        const reason = body?.errors?.[0]?.message;

        return failed(
          typeof reason === 'string' && reason
            ? `URL shortener: ${reason}`
            : 'URL shortener did not return a URL.',
        );
      }

      return new ExternalCopy({ url: shortUrl }).copyInto();
    } catch (e) {
      // Promise aborted by timeout.
      if ((e as Error).constructor.name === 'DOMException') {
        Logger.warn(`Redirect request timed out: ${(e as Error).message}`);

        return failed('URL shortener timed out.');
      }

      Logger.warn(`Redirect request failed: ${(e as Error).cause ?? (e as Error).message}`);

      return failed('URL shortener could not be reached.');
    } finally {
      this.concurrencyCounter--;
    }
  }

  private timeout() {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), this.config.fetchTimeout);

    return controller.signal;
  }

  private dnsLookup(hostname: string, options: dns.LookupOptions, cb: (e: Error | null, address: string | dns.LookupAddress[], family?: number) => void) {
    dns.lookup(hostname, options, (err, addr, fam) => {
      if (err !== null) {
        return cb(err, '', fam);
      }

      const addresses = Array.isArray(addr) ? addr : [addr];

      try {
        for (const lookupAddress of addresses) {
          const value = typeof lookupAddress === 'string' ? lookupAddress : lookupAddress.address;

          this.throwIfPrivateIP(value);
        }
      } catch (e) {
        return cb((e as Error), '', fam);
      }

      cb(null, addr || '', fam);
    });
  }

  private dispatcherFactory(origin: string, options: Pool.Options) {
    const url = new URL(origin);

    const ipv6adresss = url.hostname.match(/^\[(.*)\]$/);

    if (ipv6adresss?.[1] && ip.isV6Format(ipv6adresss?.[1])) {
      this.throwIfPrivateIP(ipv6adresss?.[1]);
    }

    if (ip.isV4Format(url.hostname) || ip.isV6Format(url.hostname)) {
      this.throwIfPrivateIP(url.hostname);
    }

    return new Pool(origin, options);
  }

  private throwIfPrivateIP(i: string) {
    if (ip.isPrivate(i)) {
      throw new Error(`Access to ${i} is disallowed`);
    }
  }

  private async parseBlob(blob: Blob | import('buffer').Blob): Promise<string> {
    let data: any;
    try { data = JSON.parse(await blob.text()); }
    catch { data = await blob.text(); }

    return data;
  }
};

const configuration = {
  ...defaultConfig,
  ...config,
} as Config;

new Evaluator(configuration);
