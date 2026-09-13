import { describe, expect, it } from "vitest";
import { isProductLifecycleRequest, isProductStatusRequest } from "../../scripts/observe-public-ui.mjs";

const productStatus = JSON.stringify({ schema: "connect.control.v1", actionId: "product.status", operation: "query", input: {} });

describe("browser product-status observation", () => {
  it("tracks the Product Control status query that drives the rendered frame", () => {
    expect(isProductStatusRequest("http://127.0.0.1:1455/v1/ui/action", productStatus)).toBe(true);
  });

  it("does not count another UI action or legacy endpoint as a status refresh", () => {
    expect(isProductStatusRequest("http://127.0.0.1:1455/v1/ui/action", JSON.stringify({ schema: "connect.control.v1", actionId: "product_state.get", operation: "query", input: {} }))).toBe(false);
    expect(isProductStatusRequest("http://127.0.0.1:1455/v1/ui/status", productStatus)).toBe(false);
  });

  it("identifies only a valid public lifecycle commit", () => {
    expect(isProductLifecycleRequest("http://127.0.0.1:1455/v1/ui/action", JSON.stringify({ schema: "connect.control.v1", actionId: "product.lifecycle", operation: "commit", input: { action: "uninstall-preserve" } }))).toBe(true);
    expect(isProductLifecycleRequest("http://127.0.0.1:1455/v1/ui/action", JSON.stringify({ schema: "connect.control.v1", actionId: "product.lifecycle", operation: "commit", input: { action: "destroy-all" } }))).toBe(false);
  });
});
