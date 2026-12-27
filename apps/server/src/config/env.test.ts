import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEnv } from "./env";

describe("parseEnv", () => {
  it("reads required database settings and defaults", () => {
    const env = parseEnv({
      DATABASE_URL: "postgresql://emucapsule:emucapsule@localhost:5432/emucapsule",
    });
    assert.equal(env.PORT, 3000);
    assert.equal(env.API_PREFIX, "api");
    assert.equal(env.STORAGE_DRIVER, "local");
    assert.equal(env.SCREENSCRAPER_SOFTNAME, "emucapsule");
  });

  it("rejects a missing database url", () => {
    assert.throws(() => parseEnv({}), /DATABASE_URL/);
  });
});
