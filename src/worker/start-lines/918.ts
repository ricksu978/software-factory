// #918: a merge conflict pass runs after the repo's setup and is briefed with the repo's own test commands.
import { CONFLICT_COMMANDS_LINE } from "../../cell/engine.ts";

export const line = (): string => CONFLICT_COMMANDS_LINE;
