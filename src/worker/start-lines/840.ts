// #840: a merge of the base whose commit changes a locked feature file moves the item to FeatureChangeRequest.
import { MERGE_FEATURE_CHANGE_LINE } from "../../core/feature-change.ts";

export const line = (): string => MERGE_FEATURE_CHANGE_LINE;
