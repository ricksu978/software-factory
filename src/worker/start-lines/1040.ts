// #1040: a CI run a person cancelled ends the claim as pending CI does, and the scheduler holds the item back.
import { CANCELLED_CI_LINE } from "../../cell/ci-cap.ts";

export const line = (): string => CANCELLED_CI_LINE;
