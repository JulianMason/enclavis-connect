import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { RepairDoctorV1, RepairFixV1 } from "../contracts/types.js";
import type { AgentAdapter } from "../internal/agents/agent-adapter.js";
import type { GrantRegister } from "../internal/agents/grants.js";
import { brainAsk } from "../internal/agents/memory-models.js";
import { liveAttachments } from "../internal/persistence/attachment-store.js";
import { doctorAgentId } from "../internal/persistence/memory-store.js";
import { listCatalogueModels } from "../internal/persistence/model-connection-store.js";
import { readDefaultModelRoute } from "../internal/persistence/model-route-store.js";
import { noteFault } from "../internal/reports/report-faults.js";
import { redactLine } from "../internal/reports/report-redact.js";
import { setRepairDoctor, type FailedRepair } from "./repair-progress.js";
import { harnessFailing } from "./running-harness.js";

/** The connect-doctor skill. A packaged daemon carries it from its build; a run from the source reads the file. */
const doctorSkill = (): string => process.env.ENCLAVIS_CONNECT_DOCTOR_SKILL ?? readFileSync(new URL("../../skills/connect-doctor/SKILL.md", import.meta.url), "utf8");

const fixes: readonly (RepairFixV1 | "none")[] = ["repair", "new_pass", "none"];
const lastStates = (repair: FailedRepair): ReadonlyMap<string, string> => new Map(repair.events.map((event) => [event.step, event.state]));

/** The bundle the owner's model reads, each line redacted. Nothing else about the Mac or the person goes with it. */
export const doctorBundle = (repair: FailedRepair, name: string, version: string, cause: string | undefined): string => {
  const result = repair.result;
  const files = repair.events.find((event) => event.step === "write" && event.state === "done")?.files ?? [];
  const errors = [...new Set([
    ...repair.events.filter((event) => event.state === "failed" && event.say !== undefined).map((event) => `${event.step}: ${event.say}`),
    result === undefined || !("reason" in result) ? undefined : `result: ${result.status} ${result.reason}`,
    result !== undefined && "detail" in result ? result.detail : undefined,
    result !== undefined && "canaryDetail" in result ? result.canaryDetail?.model : undefined,
    result !== undefined && "canaryDetail" in result ? result.canaryDetail?.tool : undefined,
    cause,
  ].flatMap((text) => text?.split("\n") ?? []).filter((line) => line.trim() !== ""))];
  // ponytail: the diff is cut at 120 lines; a model that needs more is not asked with more.
  const diff = files.flatMap((file) => [`file ${file.path}`, ...file.lines.map((line) => `${line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "} ${line.text}`)]).slice(0, 120);
  return [
    `HARNESS: ${name} ${version}`,
    "CANARIES:", ...[...lastStates(repair)].map(([step, state]) => `${step}: ${state}`),
    "SETTINGS_DIFF:", ...diff,
    "ERRORS:", ...errors,
  ].map((line) => redactLine(line).slice(0, 400)).join("\n");
};

/** Plain words for the owner: no dashes, emoji, paths or keys, two sentences at most. */
const plainWhy = (text: unknown): string => typeof text !== "string" ? "" : redactLine(text)
  .replace(/\p{Extended_Pictographic}/gu, "")
  .replace(/\s+[-‐-―−]+\s+/g, ", ")
  .replace(/[-‐-―−]/g, " ")
  .replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s/).slice(0, 2).join(" ").slice(0, 300);

/** The model's answer, read as one fix from the list and nothing else. */
export const readProposal = (answer: string): RepairDoctorV1 => {
  let said: { fix?: unknown; why?: unknown } | undefined;
  try { said = JSON.parse(answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1)) as typeof said; } catch { said = undefined; }
  const fix = fixes.find((each) => each === said?.fix);
  const why = plainWhy(said?.why);
  if (fix === undefined) return { state: "no_fix", why: "Your model did not propose a fix that Connect can make." };
  if (fix === "none") return { state: "no_fix", why: why || "Your model found no fix that Connect can make." };
  return { state: "proposed", fix, why };
};

/** The model Connect asks: the owner's default model, else the first model Connect offers. */
const doctorModel = (database: DatabaseSync): string | undefined => readDefaultModelRoute(database)?.modelKey ?? listCatalogueModels(database)[0]?.operationKey;

/**
 * After a repair whose own steps failed, asks the owner's own model through Connect's door, under a pass of
 * its own, which fix on the skill's list could help. The answer is a proposal only: the owner confirms it.
 * The same failure becomes a problem report, which the owner's report setting sends, holds or drops.
 */
export const startRepairDoctor = (database: DatabaseSync, adapters: readonly AgentAdapter[], grants: GrantRegister, origin: () => string): void => {
  const ask = brainAsk(origin, () => grants.issue(doctorAgentId).token);
  setRepairDoctor(async (repair) => {
    const adapter = adapters.find((each) => each.agentId === repair.agentId);
    const row = liveAttachments(database).find((each) => each.agentId === repair.agentId);
    const name = adapter?.displayName ?? repair.agentId;
    const cause = adapter === undefined || row === undefined ? undefined : await harnessFailing(adapter, { agentId: row.agentId, displayName: name, binaryPath: row.binaryPath, binaryVersion: row.binaryVersion, configPath: row.configPath, supported: true }).catch(() => undefined);
    const bundle = doctorBundle(repair, name, row?.binaryVersion ?? "unknown", cause);
    const model = doctorModel(database);
    // A cause Connect knows already names its fix, so the owner's model is not asked and the report names the cause.
    const known = repair.events.find((event) => event.cause !== undefined)?.cause;
    let answer: RepairDoctorV1 | undefined;
    if (known !== undefined) answer = undefined;
    else if (model === undefined) answer = { state: "unavailable", why: "Connect has no model to ask. Add a model in Models, then try again." };
    else {
      try { answer = readProposal(await ask(model, doctorSkill(), bundle, 400)); }
      catch { answer = { state: "unavailable", why: "Your model did not answer. Try again later." }; }
    }
    const failed = [...lastStates(repair)].find(([, state]) => state === "failed")?.[0] ?? "unknown";
    const proposed = known ?? (answer?.state === "proposed" ? answer.fix : answer?.state);
    noteFault("harness", `doctor:${repair.agentId}`, Object.assign(new Error(`A repair of ${name} failed at the ${failed} step. ${known === undefined ? "The doctor answered" : "Connect knew the cause and asked no model:"} ${proposed}.`), { name: `Doctor_${proposed}` }), {
      reproduce: [`Repair ${name} ${row?.binaryVersion ?? ""} from the Connect window.`, ...bundle.split("\n").filter((line) => !line.startsWith("+ ") && !line.startsWith("- ") && !line.startsWith("  "))].slice(0, 30),
      key: `${failed}>${proposed}`,
    });
    return answer;
  });
};
