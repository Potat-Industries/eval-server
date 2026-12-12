import type { CommandCall } from '../bridge.js';

export interface EvalResponse {
  data: any[];
  statusCode: number;
  duration: number;
  errors?: { message: string }[];
  /** used for Eval over WebSocket */
  id?: number | string;
}

export type EvalRequestHandler = (code: string, msg: any, call?: CommandCall) => Promise<EvalResponse>;
