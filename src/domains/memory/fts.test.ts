import { describe, expect, it } from "bun:test";
import { toFtsQuery } from "./fts.ts";

describe("toFtsQuery", () => {
  it("quotes tokens and joins with OR", () => {
    expect(toFtsQuery("mom's birthday dinner?")).toBe('"mom" OR "birthday" OR "dinner"');
  });

  it("drops 1-character tokens", () => {
    expect(toFtsQuery("a dentist b")).toBe('"dentist"');
  });

  it("returns null when nothing is left", () => {
    expect(toFtsQuery("")).toBeNull();
    expect(toFtsQuery('" - * : ( )')).toBeNull();
    expect(toFtsQuery("a b c")).toBeNull();
    expect(toFtsQuery("😀")).toBeNull();
  });

  it("keeps accented and non-latin letters and digits", () => {
    expect(toFtsQuery("café 東京 2024")).toBe('"café" OR "東京" OR "2024"');
  });

  it("neutralises FTS syntax", () => {
    expect(toFtsQuery('-foo NEAR( a:b "x"')).toBe('"foo" OR "NEAR"');
    expect(toFtsQuery("OR")).toBe('"OR"');
  });
});
