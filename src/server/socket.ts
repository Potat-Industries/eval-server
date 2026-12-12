import * as http from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import type { EvalRequestHandler } from './types';
import { sameToken } from './auth.js';
import { toAnswer, type CommandAnswer } from '../bridge.js';
import Logger from '../util/logger.js';

export const EventCode = {
  RECEIVED_DATA: 4000,
  RECONNECT: 4001,
  UNKNOWN_ERROR: 4002,
  INVALID_ORIGIN: 4003,
  DISPATCH: 4004,
  HEARTBEAT: 4005,
  MALFORMED_DATA: 4006,
  UNAUTHORIZED: 4007,
  COMMAND: 4008,
} as const;

export type EventCodes = typeof EventCode[keyof typeof EventCode];

export interface EvalMessage {
  id?: number | string;
  code?: string;
  msg?: Record<string, any>;
  /** The bot answers `command()` calls for this run. */
  commands?: unknown;
  error?: string;
}

interface EvalWebSocket extends WebSocket {
  _pingInterval: NodeJS.Timeout;
}

export class EvalSocket {
  private ws: WebSocketServer;

  /** Calls waiting for the bot, answered only by the client they went to. */
  private readonly calls = new Map<string, {
    client: EvalWebSocket;
    resolve: (answer: CommandAnswer) => void;
    timeout: NodeJS.Timeout;
  }>();

  private readonly authToken: string;
  private readonly handleEvalRequest: EvalRequestHandler;

  public constructor(
    server: http.Server,
    authToken: string,
    handleEvalRequest: EvalRequestHandler,
  ) {
    this.authToken = authToken;
    this.handleEvalRequest = handleEvalRequest;

    this.ws = new WebSocketServer({
      server: server,
      path: '/socket',
    });

    this.ws.on('connection', (client: EvalWebSocket, req: http.IncomingMessage) => {
      const url = new URL(req.url!, `http://${req.headers.host}`);
      const token = url.searchParams.get('auth');

      if (!token || !this.validateToken(token)) {
        Logger.error('Unauthorized socket connection.', token ?? 'No token provided');
        return client.close(EventCode.UNAUTHORIZED, 'Unauthorized');
      }

      Logger.debug('New socket connection established.');
      this.setupListeners(client);
    });
  }

  private setupListeners(client: EvalWebSocket): void {
    client.on('message', async (msg: MessageEvent) => {
      let data: EvalMessage;
      try {
        data = JSON.parse(msg.toString()); 
      } catch {
        return this.send(
          client,
          { error: 'Malformed JSON received.' },
          EventCode.MALFORMED_DATA,
        );
      }

      if (!data?.id || typeof data.id !== 'string') {
        return this.send(
          client,
          { error: 'Invalid or missing ID.' },
          EventCode.MALFORMED_DATA,
        );
      }

      const call = this.calls.get(data.id);
      if (call) {
        if (call.client === client) {
          this.settle(data.id, toAnswer(data as Parameters<typeof toAnswer>[0]));
        }

        return;
      }

      if (!data?.code || typeof data.code !== 'string') {
        return this.send(
          client,
          { error: 'Invalid or missing code.' },
          EventCode.MALFORMED_DATA,
        );
      }

      const run = data.id;
      const response = await this.handleEvalRequest(
        data.code,
        data.msg,
        data.commands === true ? (text, timeout) => this.call(client, run, text, timeout) : undefined,
      );
      this.send(client, {
        ...response,
        id: data.id,
      }, EventCode.DISPATCH);
    });

    client.on('close', () => {
      clearInterval(client._pingInterval);
      for (const [id, call] of this.calls) {
        if (call.client === client) {
          this.settle(id, { error: 'The bot disconnected before the command answered.' });
        }
      }
    });

    client.on('error', () => {
      client.close(
        EventCode.UNKNOWN_ERROR,
        'An unknown error occurred.',
      );
    });

    client._pingInterval = setInterval(() => {
      this.send(
        client,
        { timestamp: Date.now(), message: this.pickMessage() },
        EventCode.HEARTBEAT,
      );
    }, 30_000);
  }

  /** Never rejects. */
  public call(client: EvalWebSocket, run: string, text: string, timeout: number): Promise<CommandAnswer> {
    if (client.readyState !== WebSocket.OPEN) {
      return Promise.resolve({ error: 'The bot is not connected.' });
    }

    const id = randomUUID();

    return new Promise((resolve) => {
      this.calls.set(id, {
        client,
        resolve,
        timeout: setTimeout(() => {
          this.settle(id, { error: 'The command took too long to answer.' });
        }, timeout),
      });

      this.send(client, { id, run, text }, EventCode.COMMAND);
    });
  }

  private settle(id: string, answer: CommandAnswer): void {
    const call = this.calls.get(id);
    if (!call) {
      return;
    }

    clearTimeout(call.timeout);
    this.calls.delete(id);
    call.resolve(answer);
  }

  private send(client: EvalWebSocket, data: any, op: EventCodes = EventCode.DISPATCH): void {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify({ opcode: op, data }));
    }
  }

  private validateToken(auth: string): boolean {
    return sameToken(this.authToken, auth);
  }

  /** Extremely critical */
  private pickMessage(): string {
    const messages = [
      'Skibidy toilet!!',
      'fortniteburger.net',
      'amongus.............',
      'LOL',
      'You are in a maze of twisty little passages, all alike',
      'I am a fish',
      'potatoes are actually vegetables did you know this, have you heard about this?',
      'hamburger',
    ];

    const randomMessage = messages[Math.floor(Math.random() * messages.length)];
    if (randomMessage) {
      return randomMessage;
    }

    return 'ping';
  }
}
