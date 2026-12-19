export type Control = {
  name: string;
  kind: "text" | "checkbox" | "select" | "textarea";
  value: string;
  checked: boolean;
  disabled: boolean;
};

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };

const decode = (text: string) =>
  text.replace(/&(amp|lt|gt|quot|#39);/g, (_, name) => ENTITIES[name]);

type Fieldset = { disabled: boolean; legends: number; inFirstLegend: boolean };

// HTMLRewriter is callback based: this keeps local mutable state and returns plain data
export const parseForm = async (html: string): Promise<Control[]> => {
  const controls: Control[] = [];
  const fieldsets: Fieldset[] = [];
  const textareas = new Map<Control, string>();
  const options = new Map<Control, { value: string; selected: boolean }[]>();
  let open: Control | null = null;

  const add = (
    name: string | null,
    kind: Control["kind"],
    disabled: boolean,
    value = "",
    checked = false,
  ) => {
    if (!name) return null;
    const blocked = fieldsets.some((f) => f.disabled && !f.inFirstLegend);
    const control = { name, kind, value, checked, disabled: disabled || blocked };
    controls.push(control);
    return control;
  };

  const form = "form.settings-form";
  await new HTMLRewriter()
    .on(`${form} fieldset`, {
      element(el) {
        fieldsets.push({ disabled: el.hasAttribute("disabled"), legends: 0, inFirstLegend: false });
        el.onEndTag(() => void fieldsets.pop());
      },
    })
    .on(`${form} legend`, {
      element(el) {
        const fieldset = fieldsets.at(-1);
        if (!fieldset || fieldset.legends++) return;
        fieldset.inFirstLegend = true;
        el.onEndTag(() => void (fieldset.inFirstLegend = false));
      },
    })
    .on(`${form} input`, {
      element(el) {
        const type = el.getAttribute("type") ?? "text";
        if (type === "button" || type === "submit") return;
        const checkbox = type === "checkbox";
        add(
          el.getAttribute("name"),
          checkbox ? "checkbox" : "text",
          el.hasAttribute("disabled"),
          decode(el.getAttribute("value") ?? (checkbox ? "on" : "")),
          el.hasAttribute("checked"),
        );
      },
    })
    .on(`${form} textarea`, {
      element(el) {
        open = add(el.getAttribute("name"), "textarea", el.hasAttribute("disabled"));
        if (open) textareas.set(open, "");
      },
      text(chunk) {
        if (open) textareas.set(open, textareas.get(open)! + chunk.text);
      },
    })
    .on(`${form} select`, {
      element(el) {
        open = add(el.getAttribute("name"), "select", el.hasAttribute("disabled"));
        if (open) options.set(open, []);
      },
    })
    .on(`${form} option`, {
      element(el) {
        if (open)
          options.get(open)?.push({
            value: decode(el.getAttribute("value") ?? ""),
            selected: el.hasAttribute("selected"),
          });
      },
    })
    .transform(new Response(html))
    .text();

  return controls.map((control) => {
    const text = textareas.get(control);
    if (text !== undefined) return { ...control, value: decode(text.replace(/^\n/, "")) };
    const choices = options.get(control);
    return choices
      ? { ...control, value: (choices.find((o) => o.selected) ?? choices[0])?.value ?? "" }
      : control;
  });
};

export const submission = (controls: Control[]): [string, string][] =>
  controls
    .filter((c) => !c.disabled && (c.kind !== "checkbox" || c.checked))
    .map((c) => [c.name, c.value]);
