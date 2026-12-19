import { describe, expect, it } from "bun:test";
import { parseForm, submission } from "./html-form.ts";

describe("form parsing", () => {
  it("builds the submission a browser would send", async () => {
    const html = `
      <form class="settings-form">
        <input type="text" name="plain" value="a &amp; b">
        <input type="checkbox" name="on" checked>
        <input type="checkbox" name="off">
        <input type="text" value="nameless">
        <select name="mode"><option value="a">A</option><option value="b" selected>B</option></select>
        <select name="first"><option value="x">X</option><option value="y">Y</option></select>
        <textarea name="note">Line &lt;1&gt;</textarea>
        <fieldset disabled>
          <legend><input type="checkbox" name="toggle" checked></legend>
          <input type="text" name="inside" value="y">
        </fieldset>
      </form>
      <form><input name="elsewhere" value="z"></form>`;

    expect(submission(await parseForm(html))).toEqual([
      ["plain", "a & b"],
      ["on", "on"],
      ["mode", "b"],
      ["first", "x"],
      ["note", "Line <1>"],
      ["toggle", "on"],
    ]);
  });
});
