// Nomba sends and accepts amounts in naira. Ezinne Mart stores them in kobo,
// as whole numbers, so that 0.1 + 0.2 never becomes 0.30000000000000004.
export const toKobo = (naira: number | string): number => Math.round(Number(naira) * 100);

export const toNaira = (kobo: number): number => kobo / 100;

// Validates untrusted input (CLI args, request bodies) before it becomes money: at most two
// decimal places, and strictly above zero. Convert once at the edge with this; everywhere else,
// move amounts around as kobo integers and only call toNaira back at the Nomba SDK boundary.
export function parseAmountToKobo(input: number | string): number {
  const text = String(input).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) {
    throw new RangeError(`Invalid amount: ${input}`);
  }
  const kobo = Math.round(Number(text) * 100);
  if (kobo <= 0) {
    throw new RangeError(`Amount must be greater than zero: ${input}`);
  }
  return kobo;
}

export const formatNaira = (kobo: number): string =>
  `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
