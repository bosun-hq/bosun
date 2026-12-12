/** Stored on the device, independent of account and the current usage filters. */
export const usageChartStyles = [
  { id: "swimlanes", label: "多 Agent 泳道" },
  { id: "stacked", label: "交互堆叠细柱" },
  { id: "cumulative_matrix", label: "累计与矩阵" },
] as const;

export type UsageChartStyle = typeof usageChartStyles[number]["id"];

export function readUsageChartStyle(value: unknown): UsageChartStyle {
  return usageChartStyles.find(style => style.id === value)?.id ?? "swimlanes";
}
