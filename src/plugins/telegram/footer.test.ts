import { describe, expect, it } from "bun:test";
import { makeFooter } from "./footer.ts";

describe("makeFooter", () => {
  it("always reports failures, shows saves only on request and omits zero counts", () => {
    expect(makeFooter({ saved: 1, failed: 2 }, false)).toBe("1 change saved, 2 failed");
    expect(makeFooter({ saved: 0, failed: 3 }, false)).toBe("3 failed");
    expect(makeFooter({ saved: 2, failed: 0 }, false)).toBeUndefined();
    expect(makeFooter({ saved: 2, failed: 0 }, true)).toBe("2 changes saved");
    expect(makeFooter({ saved: 0, failed: 0 }, true)).toBeUndefined();
  });
});
