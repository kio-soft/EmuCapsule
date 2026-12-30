import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadScanExtensions, parseScanExtensions, saveScanExtensions } from "./scan-extensions";

describe("scan extensions", () => {
  it("splits on common separators and removes duplicates", () => {
    assert.deepEqual(parseScanExtensions("nes, .FDS，*.nes、unf  unif").extensions, [
      ".nes",
      ".fds",
      ".unf",
      ".unif",
    ]);
  });

  it("explains empty, invalid and archive input", () => {
    assert.match(parseScanExtensions(" , ").error ?? "", /至少填写一个/);
    assert.match(parseScanExtensions("*").error ?? "", /无效/);
    assert.match(parseScanExtensions(".nes .zip").error ?? "", /不用填写 \.zip/);
    assert.match(parseScanExtensions("7z").error ?? "", /rar 或 7z/);
  });

  it("remembers extensions per platform and falls back to defaults", () => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
      },
    });
    assert.equal(loadScanExtensions("p1", "snes"), ".sfc, .smc");
    assert.equal(loadScanExtensions("p2", "custom"), "");
    saveScanExtensions("p1", [".sfc"]);
    saveScanExtensions("p2", [".pce"]);
    assert.equal(loadScanExtensions("p1", "snes"), ".sfc");
    assert.equal(loadScanExtensions("p2", "custom"), ".pce");
    store.set("emucapsule.scanExtensions", "broken");
    assert.equal(loadScanExtensions("p1", "snes"), ".sfc, .smc");
  });
});
