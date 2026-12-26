// #1292: a retry after a stall keeps the stalled attempt's findings, and a claim at green asks instead of crashing.
import { CI_FAILURE_KEPT_LINE } from "../../cell/ci-failure.ts";

export const line = (): string => CI_FAILURE_KEPT_LINE;
