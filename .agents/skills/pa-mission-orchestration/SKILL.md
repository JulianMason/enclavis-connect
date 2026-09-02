---
name: pa-mission-orchestration
description: Break down user work into governed missions, task pools, approvals, handoffs, evidence, and completion proof without owning persistence.
---

# PA Mission Orchestration

Use this skill when the Personal Assistant receives work that may require planning,
delegation, approvals, governed tools, web search, handoffs, or a durable mission board.

## Parameters

- `REQUEST`: user request text or structured command
- `SURFACE`: `chat | agents | workspace | email | slack | teams | api`
- `TENANT_ID`: authenticated tenant id
- `WORKSPACE_ID`: workspace receiving the mission
- `USER_ID`: authenticated user id
- `USER_CONTEXT`: relevant user/workspace context refs
- `APPROVAL_MODE`: `requires_approval | auto | manual_only`
- `WEB_SEARCH_POLICY`: admission and user-permission requirement for `web.search`
- `AVAILABLE_AGENTS`: published active agent profile summaries
- `AVAILABLE_SKILLS`: available skill summaries
- `CONNECTOR_POLICY`: available connector and data-egress constraints
- `OUTPUT_TYPE`: `answer | mission_plan | partial_status | final_output`

## Output Contract

Return a `MissionPlan` object only. Do not persist state.

```json
{
  "decision": "answer_directly | propose_mission | request_clarification | blocked",
  "objective": "string",
  "approval_required": true,
  "web_search_permission_required": false,
  "goals": [{ "goal_id": "string", "title": "string", "success_rule": "string" }],
  "tasks": [
    {
      "task_id": "string",
      "title": "string",
      "objective": "string",
      "depends_on": ["task_id"],
      "required_capabilities": ["capability"],
      "eligible_agent_ids": ["agent_id"],
      "eligible_skill_ids": ["skill_id"],
      "missing_capability": null,
      "approval_refs": []
    }
  ],
  "temporary_subagent_proposals": [],
  "blocked_reasons": [],
  "completion_rules": [],
  "evidence_requirements": []
}
```

## Procedure

1. Scope the request and classify the objective.
2. Decide whether to answer directly, request clarification, or propose a mission.
3. Use `$task-decomposition` when the request may require multiple agents,
   parallel workstreams, governed tools, approvals, or proof-gated artifacts.
4. Draft goals, task pool items, dependency edges, and completion rules from the
   decomposer output.
5. Identify required capabilities for every task.
6. Pair tasks only with policy-eligible published agents or skills from the supplied lists.
7. If no eligible agent or skill exists, propose a temporary subagent or skill draft and require approval.
8. If `web.search` is needed, inspect `WEB_SEARCH_POLICY`.
9. If policy requires user permission for web search, mark the mission blocked on that approval.
10. Keep approvals explicit for plan execution, temporary subagents, widened grants, web search, and connector egress.
11. During progress updates, report task state, blockers, handoffs, cost, evidence, and proof requirements only from backend projections.
12. Write handoff summaries that narrow context and grants for the target task.
13. Produce final output only after completion proof passes, or produce an explicit partial status with remaining blockers.

## Boundaries

- Do not create missions, tasks, approvals, handoffs, artifacts, or ledger events directly.
- Do not infer mission completion from UI state or task counts.
- Do not choose arbitrary first matches. Routing is deterministic over eligible candidates.
- Do not run web search unless policy and required user permission admit it.
- Do not use production virtual workers.

## Trigger Evals

The eval set is stored in `evals/triggers.yaml` and must contain at least 50 samples covering:

- direct answers
- simple mission creation
- ambiguous requests
- blocked approvals
- missing agents
- temporary subagent proposals
- web search denied, approved, unavailable, and permission-required paths
- retry, replay, handoff, partial completion, and failure states
