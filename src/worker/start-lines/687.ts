// #687: readiness passes the rules line for an item with no rules section that changes only spec §7 or §8.
import { OUTSIDE_RULES_LINE } from "../../gate/readiness.ts";

export const line = (): string => OUTSIDE_RULES_LINE;
