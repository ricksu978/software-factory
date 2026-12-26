// #1210: GitHub requests give up at the factory's own limit, on the clock TimedOctokit is built with, which a test can move.
import { GITHUB_REQUEST_LIMIT_LINE } from "../../adapters/github/timed.ts";

export const line = (): string => GITHUB_REQUEST_LIMIT_LINE;
