// PBI 545: how the address stage's agent ends. An address attempt passes only when its agent's last message ends with
// the stage's completion result, ADDRESS_DONE, on a line of its own. An agent that ends any other way fails the
// attempt: one that stops after a tool was denied, runs out of turns, ends with no completion result, or stops to wait
// for instructions. The failed attempt's record gives the agent's last message as its reason and lists each tool call
// that was denied.

/** The address stage's completion result: the last line of the PR addresser's last message once it has finished. */
export const ADDRESS_DONE = "ADDRESS DONE";

/** One tool call the agent was denied, as the SDK's result message lists it in `permission_denials`. */
export type DeniedCall = { tool: string; input: Record<string, unknown> };
