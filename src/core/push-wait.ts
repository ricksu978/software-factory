/**
 * #1320: the message on an attempt the control plane stopped while its push waited for GitHub's rate limit to reset.
 * Nothing was pushed, so the cell API starts the stage afresh rather than resume the attempt from the branch, as for
 * UNLOCK_STOPPED and ITEM_WITHDRAWN. The cell sends it first in the message, so a report's message starts with it.
 */
export const PUSH_WAIT_STOPPED = "Stopped by the control plane while a push waited for GitHub's rate limit to reset, so nothing was pushed.";
