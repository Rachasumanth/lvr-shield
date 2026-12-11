/** Strip anything that could carry a secret from an error string before it is stored, logged or returned: API keys in query strings, Helius-style URLs, CoinGecko keys. */
export const redact = (msg: string): string =>
  String(msg)
    .replace(/api-key=[^&\s"']+/gi, "api-key=***")
    .replace(/CG-[A-Za-z0-9]+/g, "CG-***")
    .replace(/https?:\/\/[^\s"')]+/g, "<url>");
