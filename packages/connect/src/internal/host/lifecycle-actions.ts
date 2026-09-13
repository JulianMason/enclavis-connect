import actions from "../../contracts/host-lifecycle-actions.json" with { type: "json" };

export type HostLifecycleAction = keyof typeof actions.actions;
export type HostLifecycleCommand = readonly [string, ...string[]];

export const lifecycleCommand = (action: string): HostLifecycleCommand => {
  // SAFETY: the runtime key check below is the closed host action contract.
  const entry = actions.actions[action as HostLifecycleAction];
  if (!entry) throw new Error("unsupported Connect lifecycle action");
  // SAFETY: the JSON contract declares daemon as a non-empty command tuple.
  return ["lifecycle", ...entry.daemon] as HostLifecycleCommand;
};

export const lifecycleHandoffCommand = (action: string): HostLifecycleCommand => {
  lifecycleCommand(action);
  return ["lifecycle", "schedule", action];
};
