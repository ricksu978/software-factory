// What the steps #850's scenarios share with other features hand over to, when the scenario is one of #850's.
//
// It imports no step file on purpose. Cucumber runs hooks in the order their files load, and pbi-784 and pbi-806's
// BeforeSteps must run after pbi-550's. A step file that loads early, such as pbi-131's, would load pbi-550's imports
// first if it imported pbi-850.steps.ts, and so put those hooks the wrong way round.
type Handlers = {
  branchAt(world: object, label: string): void;
  noCiCheck(world: object): void;
  nextClaim(world: object): Promise<void>;
  openRunDetail(world: object): Promise<void>;
};

let handlers: Handlers | null = null;

/** pbi-850.steps.ts gives its handlers here as it loads. */
export function handOverTo(h: Handlers): void {
  handlers = h;
}

function given(): Handlers {
  if (!handlers) throw new Error("pbi-850.steps.ts hasn't loaded");
  return handlers;
}

export const pbi850: Handlers & { active(world: object): boolean } = {
  active: (world) => (world as { pbi850?: unknown }).pbi850 !== undefined,
  branchAt: (world, label) => given().branchAt(world, label),
  noCiCheck: (world) => given().noCiCheck(world),
  nextClaim: (world) => given().nextClaim(world),
  openRunDetail: (world) => given().openRunDetail(world),
};
