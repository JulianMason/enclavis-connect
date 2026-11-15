/* What Connect said when a Repair did not finish. The harness summary only
   says that it needs repair again, so the window keeps the words of the
   answer it got, per harness, to show beside the Repair button until a
   Repair settles. */

const KEY = "enclavis.connect.repair-said";

const all = (): Record<string, string> => {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
  } catch { return {}; }
};
const keep = (said: Record<string, string>): void => {
  try { localStorage.setItem(KEY, JSON.stringify(said)); } catch { /* the line is only lost, never wrong */ }
};

/** Keeps what Connect said about a Repair that did not finish, or forgets it when the change settled. */
export const heardRepair = (agentId: string, detail: string | undefined): void => {
  const { [agentId]: _gone, ...rest } = all();
  keep(detail === undefined ? rest : { ...rest, [agentId]: detail });
};

/** Forgets the words of each harness Connect no longer says needs repair, such
 *  as one whose attempt ended when the owner took its lines out, so they never
 *  come back beside a later, different Repair. */
export const settledRepairs = (agents: readonly { readonly agentId: string; readonly needsRepair?: boolean; readonly detecting?: boolean }[]): void => {
  const said = all();
  const kept = Object.fromEntries(Object.entries(said).filter(([agentId]) => agents.some((agent) => agent.agentId === agentId && (agent.needsRepair === true || agent.detecting === true))));
  if (Object.keys(kept).length !== Object.keys(said).length) keep(kept);
};

/** What Connect last said about this harness's unfinished Repair, if anything. */
export const repairSaid = (agentId: string): string | undefined => all()[agentId];
