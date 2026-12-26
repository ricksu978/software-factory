// #583: an item two board reads in a row leave out, with its issue open and labelled, goes to NeedsInput.
import { OFF_BOARD_LINE } from "../../store/board-misses.ts";

export const line = (): string => OFF_BOARD_LINE;
