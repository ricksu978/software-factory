// #850: a resumed Green passes on an earlier gate pass at the branch head, and its resume brief names the factory's stop.
import { RESUMED_GREEN_LINE } from "../../cell/engine.ts";

export const line = (): string => RESUMED_GREEN_LINE;
