# Task Decomposition Best Practices

## Description

Reference notes for `$task-decomposition` policy updates and audits. Read when
checking whether a user objective should remain a direct answer, become a
single-agent mission, or decompose into parallel governed agent tasks.

Use these notes when updating or auditing `$task-decomposition`.

## Source-Backed Heuristics

- Start with the simplest sufficient topology. A multi-agent approach adds value
  for context isolation, parallel work, distributed ownership, specialized tool
  boundaries, or sequential capability unlocks, but a single agent with the right
  tools can be enough for many complex tasks.
  Source: [multi-agent overview](https://docs.langchain.com/oss/python/langchain/multi-agent/index).

- Prefer supervisor/subagent topology when a central coordinator should maintain
  conversation state, call multiple specialists, and synthesize results. Use a
  router when the decision is a single classification step.
  Sources: [subagents](https://docs.langchain.com/oss/python/langchain/multi-agent/subagents),
  [router comparison](https://docs.langchain.com/oss/python/langchain/multi-agent/router).

- Treat handoffs as state transitions, not loose chat messages. Pass only the
  minimum valid handoff context needed by the receiver to avoid malformed history
  and context bloat.
  Source: [handoffs](https://docs.langchain.com/oss/python/langchain/multi-agent/handoffs).

- Encode process type explicitly. Sequential processes fit strict ordered
  prerequisites. Hierarchical processes fit manager-led planning, delegation,
  validation, and dynamic assignment by capability.
  Source: [processes](https://docs.crewai.com/en/concepts/processes).

- Keep decomposition compact. Planning examples commonly decompose complex work
  into three to five subtasks, then iterate if the plan is poor.
  Source: [task decomposition](https://autogenhub.github.io/autogen/docs/topics/task_decomposition/).

- Use known workflow patterns intentionally: prompt chaining for ordered
  transforms, routing for classification, parallelization for independent
  subtasks, orchestrator-workers for dynamic delegation, and evaluator-optimizer
  for proof or refinement loops.
  Sources: [workflow patterns](https://developers.cloudflare.com/agents/patterns/),
  [prescriptive workflow patterns](https://docs.aws.amazon.com/prescriptive-guidance/latest/agentic-ai-patterns/agentic-workflow-patterns.html).

- Multi-agent systems should expose flexible interaction behavior and clear
  operating modes for tools, human input, and specialist conversations.
  Source: [multi-agent conversation paper](https://arxiv.org/abs/2308.08155).

## Enclavis Application

- Decompose by capability boundary, policy boundary, or independent deliverable.
  Do not decompose by UI layout or by every sentence in the user request.
- Default to parallel groups for research, analysis, and writing when each can
  start from the same scoped objective and workspace refs.
- Add dependencies only where an output is a true input to another task, such as
  a source bundle required before citation validation.
- Keep context packets small and explicit: include refs, excluded refs, allowed
  tools, expected output, evidence locator type, and handoff summary format.
- Preserve governance. If a task needs web search, connector egress, expanded
  budget, or a temporary mission-scoped role, the plan must surface an approval.
- Always include proof for user-facing artifacts or policy-crossing work.
