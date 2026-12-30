/** 1234.5 → "1,234.500": a KWD amount for a column whose heading names the currency. */
export function formatKwd(amount: number): string {
  return amount.toLocaleString("en-US", { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}
