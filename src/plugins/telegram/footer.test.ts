import { describe, expect, it } from "bun:test";
import type { Outcome } from "../../domains/tools.ts";
import { makeFooter } from "./footer.ts";

const done = (name: string, changed: number, failed = 0): Outcome => ({
  kind: "done",
  call: { id: `${name}-${changed}-${failed}`, name, input: {} },
  summary: "",
  changed,
  failed,
});

const failedOutcome = (name: string, failed = 1): Outcome => ({
  kind: "failed",
  call: { id: `${name}-f`, name, input: {} },
  error: "x",
  failed,
});

const footer = (rounds: Outcome[][], ended: "reply" | "error" = "reply", debug = false) =>
  makeFooter({ rounds, ended, debug });

describe("makeFooter", () => {
  it("is null for a clean reply", () => {
    expect(footer([[done("a", 2)]])).toBeNull();
    expect(footer([])).toBeNull();
  });

  it("reports failures with saved count", () => {
    expect(footer([[done("a", 2, 1)]])).toBe("2 changes saved, 1 failed");
  });

  it("uses singular and omits zero parts", () => {
    expect(footer([[done("a", 1)]], "error")).toBe("1 change saved");
    expect(footer([[failedOutcome("a", 3)]])).toBe("3 failed");
  });

  it("ignores failures corrected by a later success of the same tool", () => {
    expect(footer([[failedOutcome("a")], [done("a", 1)]])).toBeNull();
  });

  it("keeps failures when the later success is another tool or still partly failed", () => {
    expect(footer([[failedOutcome("a")], [done("b", 1)]])).toBe("1 change saved, 1 failed");
    expect(footer([[failedOutcome("a")], [done("a", 1, 1)]])).toBe("1 change saved, 2 failed");
  });

  it("shows saved changes when the loop did not end in a reply", () => {
    expect(footer([[done("a", 2)]], "error")).toBe("2 changes saved");
    expect(footer([[done("a", 0)]], "error")).toBeNull();
  });

  it("shows nonzero counts in debug", () => {
    expect(footer([[done("a", 2)]], "reply", true)).toBe("2 changes saved");
    expect(footer([[done("a", 0)]], "reply", true)).toBeNull();
  });
});
