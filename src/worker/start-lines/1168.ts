// #1168: every GitHub API client comes from the rate-limit tracker's module, and the App signs only as itself outside it.
import { OWN_CLIENTS_LINE } from "../../adapters/github/rate-limit.ts";

export const line = (): string => OWN_CLIENTS_LINE;
