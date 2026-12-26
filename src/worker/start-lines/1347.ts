// #1347: a cell whose process ends before its claim says so, names the claim's stage, and exits with an error.
import { CLAIM_UNENDED_LINE } from "../../cell/exit.ts";

export const line = (): string => CLAIM_UNENDED_LINE;
