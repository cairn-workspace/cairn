interface ListRow {
  group: string;
}

export interface ListMetrics {
  row: number;
  divider: number;
  pad: number;
  heading: (group: string) => number;
}

export function rowTop(rows: readonly ListRow[], at: number, metrics: ListMetrics): number {
  let top = metrics.pad;
  for (let i = 0; i <= at; i++) {
    const group = rows[i]?.group ?? "";
    if (i === 0 || group !== rows[i - 1]?.group) top += metrics.heading(group) + (i > 0 ? metrics.divider : 0);
    if (i < at) top += metrics.row;
  }
  return top;
}

export function wholeRowsHeight(rows: readonly ListRow[], most: number, metrics: ListMetrics): number {
  let height = 0;
  for (let i = 0; i < rows.length; i++) {
    const next = rowTop(rows, i, metrics) + metrics.row + metrics.pad;
    if (next > most && i > 0) break;
    height = next;
  }
  return height;
}
