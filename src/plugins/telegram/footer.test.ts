import { describe, expect, it } from "bun:test";
import { makeFooter } from "./footer.ts";

describe("makeFooter", () => {
  it("always reports failures, with any changes", () => {
    expect(makeFooter({ changed: 0, failed: 3 }, false)).toBe("3 failed");
    expect(makeFooter({ changed: 1, failed: 2 }, false)).toBe("1 change saved, 2 failed");
  });

  it("only shows successful writes on request and omits zero counts", () => {
    expect(makeFooter({ changed: 2, failed: 0 }, false)).toBeUndefined();
    expect(makeFooter({ changed: 2, failed: 0 }, true)).toBe("2 changes saved");
    expect(makeFooter({ changed: 0, failed: 0 }, true)).toBeUndefined();
  });
});
