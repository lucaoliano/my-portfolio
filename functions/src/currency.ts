/** Yahoo quota i titoli di Londra in pence ("GBp" o "GBX"): qui diventano sterline, come nelle transazioni. */
export function penceToPounds<T extends {
  currency?: string;
  regularMarketPrice?: number;
  regularMarketChange?: number;
}>(quote: T): T {
  if (quote.currency !== "GBp" && quote.currency !== "GBX") return quote;
  return {
    ...quote,
    currency: "GBP",
    ...(typeof quote.regularMarketPrice === "number" ? { regularMarketPrice: quote.regularMarketPrice / 100 } : {}),
    ...(typeof quote.regularMarketChange === "number" ? { regularMarketChange: quote.regularMarketChange / 100 } : {}),
  };
}
