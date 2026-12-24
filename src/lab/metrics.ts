import { encode } from "gpt-tokenizer";

/** Proxy token count: gpt-tokenizer over the JSON serialization. */
export function countTokens(value: unknown): number {
  return encode(JSON.stringify(value)).length;
}

/** Σ_{t=1..K} (tokensTools + Σ_{i=1..t} resultTokens[i]) */
export function snowball(tokensTools: number, resultTokens: number[]): number {
  let total = 0;
  let running = 0;
  for (const tokens of resultTokens) {
    running += tokens;
    total += tokensTools + running;
  }
  return total;
}
