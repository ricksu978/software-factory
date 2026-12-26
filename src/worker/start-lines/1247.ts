// #1247: a call whose agent waits on a background command past its turn is rare, and one still running 30 minutes after
// the turn ended rarer, so the worker prints this as it starts.
import { BACKGROUND_WAIT_LINE } from "../../agent/run.ts";

export const line = (): string => BACKGROUND_WAIT_LINE;
