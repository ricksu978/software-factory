// #759: an item waiting on CI is held back until every check its repo requires on main has reported on its commit.
import { REQUIRED_CHECKS_LINE } from "../../store/ci-wait.ts";

export const line = (): string => REQUIRED_CHECKS_LINE;
