export type Control = {
  name: string;
  kind: "text" | "checkbox" | "radio" | "select" | "textarea";
  value: string;
  checked: boolean;
  disabled: boolean;
};

const NOT_SUBMITTED = new Set(["button", "submit", "reset", "image", "file"]);

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export const decodeEntities = (text: string): string =>
  text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (whole, dec, hex, named) =>
    dec
      ? String.fromCodePoint(Number(dec))
      : hex
        ? String.fromCodePoint(parseInt(hex, 16))
        : (ENTITIES[named] ?? whole),
  );

type Frame = { disabled: boolean; legends: number; inFirstLegend: boolean };
type Option = { value: string | null; selected: boolean; text: string };

// HTMLRewriter is callback based, so this function keeps local mutable state and returns plain data
export const parseForm = async (
  html: string,
  formSelector = "form.settings-form",
): Promise<Control[]> => {
  const controls: Control[] = [];
  const fieldsets: Frame[] = [];
  const textareas = new Map<Control, string>();
  const selects = new Map<Control, Option[]>();
  let textarea: Control | null = null;
  let select: Control | null = null;

  const inDisabledFieldset = () => fieldsets.some((f) => f.disabled && !f.inFirstLegend);
  const base = (name: string, kind: Control["kind"], disabled: boolean): Control => ({
    name,
    kind,
    value: "",
    checked: false,
    disabled: disabled || inDisabledFieldset(),
  });

  await new HTMLRewriter()
    .on(`${formSelector} fieldset`, {
      element(el) {
        const frame: Frame = {
          disabled: el.hasAttribute("disabled"),
          legends: 0,
          inFirstLegend: false,
        };
        fieldsets.push(frame);
        el.onEndTag(() => void fieldsets.pop());
      },
    })
    .on(`${formSelector} legend`, {
      element(el) {
        const frame = fieldsets.at(-1);
        if (!frame) return;
        frame.legends += 1;
        if (frame.legends !== 1) return;
        frame.inFirstLegend = true;
        el.onEndTag(() => void (frame.inFirstLegend = false));
      },
    })
    .on(`${formSelector} input`, {
      element(el) {
        const name = el.getAttribute("name");
        const type = (el.getAttribute("type") ?? "text").toLowerCase();
        if (!name || NOT_SUBMITTED.has(type)) return;
        const kind = type === "checkbox" || type === "radio" ? type : "text";
        const fallback = kind === "text" ? "" : "on";
        controls.push({
          ...base(name, kind, el.hasAttribute("disabled")),
          value: decodeEntities(el.getAttribute("value") ?? fallback),
          checked: el.hasAttribute("checked"),
        });
      },
    })
    .on(`${formSelector} textarea`, {
      element(el) {
        const name = el.getAttribute("name");
        textarea = name ? base(name, "textarea", el.hasAttribute("disabled")) : null;
        if (!textarea) return;
        controls.push(textarea);
        textareas.set(textarea, "");
        el.onEndTag(() => void (textarea = null));
      },
      text(chunk) {
        if (textarea) textareas.set(textarea, textareas.get(textarea)! + chunk.text);
      },
    })
    .on(`${formSelector} select`, {
      element(el) {
        const name = el.getAttribute("name");
        select = name ? base(name, "select", el.hasAttribute("disabled")) : null;
        if (!select) return;
        controls.push(select);
        selects.set(select, []);
        el.onEndTag(() => void (select = null));
      },
    })
    .on(`${formSelector} option`, {
      element(el) {
        if (!select) return;
        const value = el.getAttribute("value");
        selects.get(select)!.push({
          value: value === null ? null : decodeEntities(value),
          selected: el.hasAttribute("selected"),
          text: "",
        });
      },
      text(chunk) {
        const options = select ? selects.get(select) : undefined;
        const last = options?.at(-1);
        if (last) last.text += chunk.text;
      },
    })
    .transform(new Response(html))
    .text();

  return controls.map((control) => {
    const raw = textareas.get(control);
    if (raw !== undefined) return { ...control, value: decodeEntities(raw.replace(/^\r?\n/, "")) };
    const options = selects.get(control);
    if (!options) return control;
    const chosen = options.findLast((o) => o.selected) ?? options[0];
    return {
      ...control,
      value: chosen ? (chosen.value ?? decodeEntities(chosen.text.trim())) : "",
    };
  });
};

export const submission = (controls: Control[]): [string, string][] =>
  controls
    .filter((c) => !c.disabled)
    .filter((c) => (c.kind === "checkbox" || c.kind === "radio" ? c.checked : true))
    .map((c) => [c.name, c.value]);
