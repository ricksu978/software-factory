// #843: a FEATURE CHANGE line in any result of a stage's session asks for the change, not only one in its last result.
import { SESSION_REPORT_LINE } from "../../core/feature-change.ts";

export const line = (): string => SESSION_REPORT_LINE;
