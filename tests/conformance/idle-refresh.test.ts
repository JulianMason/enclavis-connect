import { describe, expect, it, vi } from "vitest";
import { createVisibleRefreshController } from "../../apps/desktop/src/refresh-controller.js";

describe("shared UI idle refresh controller", () => {
  it("refreshes immediately, then only on a slow visible cadence", async () => {
    vi.useFakeTimers();
    try {
      let visible = true;
      const refresh = vi.fn().mockResolvedValue(true);
      const controller = createVisibleRefreshController({ refresh, isVisible: () => visible });
      controller.start();
      await vi.runAllTicks();
      expect(refresh).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(refresh).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(refresh).toHaveBeenCalledTimes(2);
      visible = false;
      controller.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(refresh).toHaveBeenCalledTimes(2);
      controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not overlap requests and performs one foreground refresh", async () => {
    vi.useFakeTimers();
    try {
      let visible = false;
      let resolveRefresh!: (value: boolean) => void;
      const refresh = vi.fn(() => new Promise<boolean>((resolve) => { resolveRefresh = resolve; }));
      const controller = createVisibleRefreshController({ refresh, isVisible: () => visible });
      controller.start();
      expect(refresh).not.toHaveBeenCalled();
      visible = true;
      controller.handleVisibilityChange();
      controller.handleFocus();
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(controller.isRefreshing()).toBe(true);
      resolveRefresh(true);
      await vi.runAllTicks();
      visible = false;
      controller.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(refresh).toHaveBeenCalledTimes(1);
      controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
