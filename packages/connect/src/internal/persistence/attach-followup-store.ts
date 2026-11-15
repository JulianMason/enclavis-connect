import type { DatabaseSync } from "node:sqlite";
import type { AgentPlanSkillV1 } from "../../contracts/types.js";

/** The Skills an approved attach still owes its harness, kept until each is added or answered not added. */
export interface AttachFollowUpRow {
  readonly planId: string;
  readonly agentId: string;
  readonly skills: readonly AgentPlanSkillV1[];
  readonly confirmationContext: string;
}

export const recordAttachFollowUp = (db: DatabaseSync, row: AttachFollowUpRow, at: string): void => {
  db.prepare("INSERT INTO attach_skill_follow_ups (plan_id, agent_id, skills_json, confirmation_context, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (plan_id) DO UPDATE SET agent_id = excluded.agent_id, skills_json = excluded.skills_json, confirmation_context = excluded.confirmation_context, created_at = excluded.created_at")
    .run(row.planId, row.agentId, JSON.stringify(row.skills), row.confirmationContext, at);
};

export const clearAttachFollowUp = (db: DatabaseSync, planId: string): void => {
  db.prepare("DELETE FROM attach_skill_follow_ups WHERE plan_id = ?").run(planId);
};

export const listAttachFollowUps = (db: DatabaseSync): readonly AttachFollowUpRow[] =>
  (db.prepare("SELECT plan_id, agent_id, skills_json, confirmation_context FROM attach_skill_follow_ups ORDER BY created_at, plan_id").all() as { plan_id: string; agent_id: string; skills_json: string; confirmation_context: string }[])
    .map((row) => ({ planId: row.plan_id, agentId: row.agent_id, skills: JSON.parse(row.skills_json) as AgentPlanSkillV1[], confirmationContext: row.confirmation_context }));
