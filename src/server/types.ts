
export interface EvalResponse {
  data: any[];
  statusCode: number;
  duration: number;
  errors?: { message: string }[];
  /** used for Eval over WebSocket */
  id?: number | string;
}

/** `bridge` lets the code call the bot's commands, see bridge.ts. */
export type EvalRequestHandler = (code: string, msg: any, bridge?: unknown) => Promise<EvalResponse>;
