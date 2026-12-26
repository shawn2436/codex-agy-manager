export const precisePercent = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });

export function displayLabel(label: string): string {
  return label
    .replace(/\b5h\b/i, "5小时")
    .replace(/\b7d\b/i, "每周")
    .replace(/^(\d+)h$/i, "$1小时")
    .replace(/^(\d+)d$/i, "$1天");
}

export function localTime(value?: string): string {
  return value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "未提供";
}

export function dateTimeBracket(value?: string): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
