// Nomba sends and accepts amounts in naira. Ezinne Mart stores them in kobo,
// as whole numbers, so that 0.1 + 0.2 never becomes 0.30000000000000004.
export const toKobo = (naira: number | string): number => Math.round(Number(naira) * 100);

export const toNaira = (kobo: number): number => kobo / 100;

export const formatNaira = (kobo: number): string =>
  `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
