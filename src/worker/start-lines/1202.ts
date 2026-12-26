// #1202: the PR addresser's new summary for a PR's description, which acts only when a review asks for one.
import { DESCRIPTION_LINE } from "../../cell/pr-body.ts";

export const line = (): string => DESCRIPTION_LINE;
