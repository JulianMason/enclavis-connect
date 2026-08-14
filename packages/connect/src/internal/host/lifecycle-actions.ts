import actions from "../../contracts/host-lifecycle-actions.json" with { type: "json" };

export type HostLifecycleAction = keyof typeof actions.actions;
export type HostLifecycleCommand = readonly [string, ...string[]];

export const lifecycleCommand = (action: string): HostLifecycleCommand => {
  const entry = actions.actions[action as HostLifecycleAction];
  if (!entry) throw new Error("unsupported Connect lifecycle action");
  return ["lifecycle", ...entry.daemon] as HostLifecycleCommand;
};
