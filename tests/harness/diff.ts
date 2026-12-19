const lcsTable = (a: string[], b: string[]): number[][] => {
  const table = Array.from({ length: a.length + 1 }, () =>
    Array.from({ length: b.length + 1 }, () => 0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i][j] =
        a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  return table;
};

const walk = (a: string[], b: string[], table: number[][], i = 0, j = 0): string[] => {
  if (i === a.length && j === b.length) return [];
  if (i < a.length && j < b.length && a[i] === b[j])
    return [`  ${a[i]}`, ...walk(a, b, table, i + 1, j + 1)];
  if (j === b.length || (i < a.length && table[i + 1][j] >= table[i][j + 1])) {
    return [`- ${a[i]}`, ...walk(a, b, table, i + 1, j)];
  }
  return [`+ ${b[j]}`, ...walk(a, b, table, i, j + 1)];
};

export const diffLines = (expected: string[], actual: string[]): string[] =>
  walk(expected, actual, lcsTable(expected, actual));
