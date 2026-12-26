// #713: the shared push step takes in a moved branch once, and a self-review retry reuses the review that passed.
import { PUSH_STEP_LINE } from "../../cell/push.ts";

export const line = (): string => PUSH_STEP_LINE;
