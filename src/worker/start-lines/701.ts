// #701: open-pr reads CI before each attempt's agent session, and ends the claim while a check is queued or running.
import { OPEN_PR_CI_CHECK_LINE } from "../../cell/ci-cap.ts";

export const line = (): string => OPEN_PR_CI_CHECK_LINE;
