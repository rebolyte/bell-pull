import * as R from "remeda";

export const interpolate = (template: string, vars: Record<string, string>): string =>
  Object.entries(vars).reduce(
    (result, [key, value]) => result.replaceAll(`{{${key}}}`, value),
    template,
  );

export const clip = (text: string, maxLength: number): string =>
  text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;

/**
 * Chunk the string by lines into segments < max length, splitting long
 * lines if needed
 */
export const chunkByLines = (maxLength: number, str: string): string[] =>
  str.length <= maxLength
    ? [str]
    : str
        .split("\n")
        .flatMap((line) => {
          const newLine = line + "\n";
          return newLine.length > maxLength
            ? R.chunk([...newLine], maxLength).map((chars) => chars.join(""))
            : [newLine];
        })
        .reduce(
          (acc, segment) => {
            const lastChunk = acc.at(-1) ?? "";
            return (lastChunk + segment).length > maxLength
              ? [...acc, segment]
              : [...acc.slice(0, -1), lastChunk + segment];
          },
          [""],
        )
        .map((chunk) => chunk.trim())
        .filter((chunk) => chunk.length > 0);
