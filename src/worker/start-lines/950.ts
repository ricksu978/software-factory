// #950: a cell whose GET /context fails on every try hands back its claim, charging no cell death.
import { HAND_BACK_LINE } from "../../cell/context-claim.ts";

export const line = (): string => HAND_BACK_LINE;
