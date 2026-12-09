// What PBI 435's check says of the second worker's scheduler ticks when it hasn't launched an item's cell (PBI 581):
// whether it took the worker lock, and each tick it ran after taking it, with its clock's time and what it claimed. A
// tick claimed each item the worker launched a cell for from that tick's start until the next tick's.

/** One scheduler tick: its clock's time as it began, and how many cells the worker had launched by then. */
export type Tick = { at: Date; launchedFrom: number };

export type Ticks = {
  /** When the worker took the worker lock, on its clock, or undefined if it never did. */
  tookAt?: Date;
  /** Each scheduler tick the worker ran after taking the lock, in order. */
  ticks: Tick[];
  /** The ids of the items the worker launched cells for, in order. */
  launched: string[];
  /** Item names by id, so a claim reads "item H" rather than the id. */
  names: Record<string, string>;
};

/** The items each tick claimed: those launched from its start until the next tick's. */
export function claims(ticks: Tick[], launched: string[]): string[][] {
  return ticks.map((t, i) => launched.slice(t.launchedFrom, ticks[i + 1]?.launchedFrom ?? launched.length));
}

/** A line for the lock, then one line per tick, or a line saying the worker ran no tick. */
export function describeTicks({ tookAt, ticks, launched, names }: Ticks): string {
  const head = tookAt
    ? `The second worker took the worker lock at ${tookAt.toISOString()} on its clock`
    : "The second worker never took the worker lock";
  if (!ticks.length) return `${head}, and ran no scheduler tick after taking it.`;
  const claimed = claims(ticks, launched);
  const lines = ticks.map((t, i) => {
    const what = claimed[i].map((id) => `item ${names[id] ?? id}`).join(" and ") || "nothing";
    return `  tick ${i + 1} at ${t.at.toISOString()} claimed ${what}`;
  });
  return [`${head}, and ran ${ticks.length} scheduler tick${ticks.length === 1 ? "" : "s"} after taking it:`, ...lines].join("\n");
}
