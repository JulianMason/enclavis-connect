---
name: task-decomposition
description: Decompose complex user objectives into governed mission plans when multiple agents, skills, tools, approvals, or parallel workstreams may be needed. Use before creating or updating a mission from chat, Mission Control, automations, or handoffs; use when deciding whether to answer directly, request clarification, block, or split work into subtasks with dependencies, capabilities, evidence requirements, and approval gates.
---

# Task Decomposition

Use this skill to turn one user objective into a small, governed mission plan. The
skill decides whether decomposition is warranted, then emits a typed plan that a
caller can persist through canonical mission services.

Read `references/best-practices.md` when changing decomposition policy, debugging
over-splitting, or auditing whether a plan should use multiple agents.

## Inputs

- `OBJECTIVE`: user request or normalized mission objective
- `REQUEST_SOURCE`: `chat | mission_control | automation | api | handoff`
- `WORKSPACE_CONTEXT`: available workspace, matter, run, and artifact refs
- `AVAILABLE_AGENTS`: published active agent summaries with capabilities and grants
- `AVAILABLE_SKILLS`: available skill summaries
- `CAPABILITY_CATALOG`: allowed capability ids and tool categories
- `POLICY_CONTEXT`: tenant, RBAC, DLP, budget, connector, and approval constraints
- `WEB_SEARCH_POLICY`: admission state for `web.search`
- `OUTPUT_REQUIREMENTS`: required artifact type, audience, deadline, and proof needs

## Decision Gate

Return `answer_directly` when the request can be satisfied from supplied state,
has one obvious workstream, needs no durable task tracking, and needs no approval.

Return `request_clarification` when the requested outcome, target corpus, tool
access, approval owner, or success rule is unclear enough that decomposition
would guess at user intent or widen access unsafely.

Return `propose_mission` when any of these are true:

- Two or more independent workstreams can run in parallel.
- Distinct capability boundaries are needed, such as research, analysis,
  writing, QA, connector access, or policy review.
- Current external information, connector egress, privileged tools, or approval
  gates are needed.
- The output needs evidence, replay, trace, review, or long-running progress.
- The user asks to coordinate agents, start a mission, build a task board, or
  produce an artifact from multiple inputs.

Return `blocked` only when policy denies the required action or a required
approval, connector, corpus, or capability is absent and no governed alternative
can be proposed.

## Procedure

1. Normalize the outcome into one `objective` and one measurable success rule.
2. Identify workstreams by deliverable and capability boundary, not by tiny
   implementation steps.
3. Keep the default plan to three to seven tasks. Add more only when the
   output has truly independent sections or compliance gates.
4. Add dependencies only for real prerequisites. Do not add edges just to make a
   visual flow; parallel tasks should have no dependency between them.
5. Put independent tasks into `parallel_groups` so the caller can show and run
   concurrent work.
6. Assign exactly one `primary_capability` per task and a short
   `required_capabilities` list.
7. Build a minimal `context_packet` for every task: goal, relevant refs, allowed
   tools, excluded data, expected output, and handoff summary format.
8. Match each task to eligible agents and skills deterministically from the
   supplied candidate lists. Prefer exact capability and grant matches.
9. If no eligible candidate exists, propose a temporary mission-scoped agent or
   skill draft and require approval instead of silently widening access.
10. Add approval refs for plan execution, web search, connector egress, budget
    expansion, temporary agents, grant widening, and external publication.
11. Add evidence requirements per task: required source locator type, proof
    event, artifact expectation, and grounding status.
12. Add one QA or proof task when the mission produces an artifact, crosses a
    policy boundary, uses external data, or will be presented to a user.
13. Validate the plan before returning it.

## Canonical Role Defaults

Use these defaults only when the request does not supply a better role map:

| Role | Primary capability | Supporting capabilities |
| --- | --- | --- |
| Planning | `planning` | `task.decompose`, `policy.scope` |
| Research | `research` | `web.search`, `docs`, `news` when admitted |
| Analysis | `analysis` | `python`, `sql`, `sheets` |
| Writing | `writing` | `document.write`, `docs`, `citations`, `style_guide` |
| QA | `qa` | `fact_check`, `policy`, `lint`, `evidence.review` |

## Output Contract

Return JSON only. Do not persist state.

```json
{
  "decision": "answer_directly | propose_mission | request_clarification | blocked",
  "reason": "short routing reason",
  "objective": "normalized user objective",
  "success_rule": "observable completion rule",
  "goals": [
    {
      "goal_id": "goal-1",
      "title": "goal title",
      "success_rule": "goal-specific success rule"
    }
  ],
  "parallel_groups": [
    {
      "group_id": "group-1",
      "task_ids": ["task-research", "task-analysis"],
      "rationale": "why these can run concurrently"
    }
  ],
  "tasks": [
    {
      "task_id": "task-research",
      "title": "Collect approved market sources",
      "objective": "Find current approved sources for the requested report.",
      "primary_capability": "research",
      "required_capabilities": ["research", "docs", "web.search"],
      "depends_on": [],
      "eligible_agent_ids": ["agent-id"],
      "eligible_skill_ids": ["skill-id"],
      "missing_capability": null,
      "context_packet": {
        "include_refs": ["workspace-ref"],
        "exclude_refs": [],
        "allowed_tools": ["docs", "web.search"],
        "handoff_summary": "sources, locators, caveats, and confidence"
      },
      "acceptance_criteria": ["At least three approved sources with locators."],
      "evidence_requirements": ["source locator for every factual claim"],
      "approval_refs": ["approval-web-search"]
    }
  ],
  "approvals": [
    {
      "approval_id": "approval-web-search",
      "reason": "web.search requires user permission",
      "required_before_task_ids": ["task-research"]
    }
  ],
  "temporary_subagent_proposals": [],
  "blocked_reasons": [],
  "completion_rules": ["All tasks complete and QA proof passes."]
}
```

## Validation Checklist

- `decision`, `objective`, and `success_rule` are present.
- Every task has title, objective, primary capability, acceptance criteria, and
  evidence requirements.
- `depends_on` references existing task ids and has no cycles.
- Tasks in the same `parallel_groups` entry do not depend on each other.
- Every required capability is allowed by `CAPABILITY_CATALOG`.
- Every task has at least one eligible agent or skill, a missing capability, or
  a temporary proposal requiring approval.
- Web search is absent, admitted, permission-gated, or blocked explicitly.
- Approvals reference real task ids and identify the gated action.
- Completion rules include proof, partial completion, and blocker reporting.

## Boundaries

- Do not create missions, tasks, approvals, handoffs, artifacts, or ledger events.
- Do not call tools, run web search, or inspect connectors from inside the skill.
- Do not split simple requests just because multiple agents exist.
- Do not use dependencies to describe visual sequence or timeline order.
- Do not emit raw internal notes, private prompts, or hidden routing rationale.
