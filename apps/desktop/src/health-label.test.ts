import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { healthLabel } from "./health-label";

describe("healthLabel", () => {
  it("shows a Chinese status for a healthy server", () => {
    assert.equal(
      healthLabel({ status: "ok", checks: { database: "ok" } }, null),
      "服务端正常",
    );
  });

  it("shows the connection error", () => {
    assert.equal(healthLabel(null, "Failed to fetch"), "服务端不可用：Failed to fetch");
  });
});
