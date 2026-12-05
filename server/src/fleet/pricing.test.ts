// Pricing resolution against a LiteLLM-shaped table written here, not the shipped snapshot, whose figures change at each
// refresh: bare Gemini 4 lookup (`gemini/<id>`), Gemini >200K long-context pricing (`_above_200k_tokens`), and dotted Claude
// minor versions from OpenTelemetry exporters (`claude-sonnet-4.6`).
import { describe, expect, it } from 'vitest';
import { litellmPrices, Pricing } from './pricing.js';
import { longLine } from './protocol.js';

const TOKENS_1M = { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0, cacheWrite1h: 0 };
/** USD per token, as LiteLLM writes a price of `usd` per million tokens. */
const perM = (usd: number): number => usd / 1e6;

describe('pricing', () => {
  const pricing = new Pricing(
    litellmPrices({
      'gemini/gemini-4-neon': { input_cost_per_token: perM(3), output_cost_per_token: perM(15), cache_read_input_token_cost: perM(0.15) },
      'gemini-3.1-pro-preview': {
        input_cost_per_token: perM(2), output_cost_per_token: perM(12), cache_read_input_token_cost: perM(0.2),
        input_cost_per_token_above_200k_tokens: perM(4), output_cost_per_token_above_200k_tokens: perM(18), cache_read_input_token_cost_above_200k_tokens: perM(0.4),
      },
      'claude-sonnet-4-6': { input_cost_per_token: perM(3), output_cost_per_token: perM(15) },
    }),
  );

  it('prices bare Gemini 4 ids through LiteLLM’s gemini/<id> entries and leaves unknown Gemini models unpriced', () => {
    expect(pricing.rowFor('gemini-4-neon')?.label).toBe('gemini/gemini-4-neon');
    // $3/M input + $15/M output + $0.15/M cacheRead = $18.15.
    expect(pricing.costOf([{ model: 'gemini-4-neon', tier: 'std', tokens: TOKENS_1M }])).toBeCloseTo(18.15, 6);
    expect(pricing.rowFor('gemini-nonexistent-99')).toBeNull();
    expect(pricing.costOf([{ model: 'gemini-nonexistent-99', tier: 'std', tokens: TOKENS_1M }])).toBeNull();
  });

  it('uses the 200K long-context threshold and _above_200k_tokens rates for Gemini models', () => {
    expect(longLine('gemini-3.1-pro-preview')).toBe(200_000);
    // std: $2 + $12 + $0.20 = $14.20; long (>200K): $4 + $18 + $0.40 = $22.40.
    expect(pricing.costOf([{ model: 'gemini-3.1-pro-preview', tier: 'std', tokens: TOKENS_1M }])).toBeCloseTo(14.2, 6);
    expect(pricing.costOf([{ model: 'gemini-3.1-pro-preview', tier: 'long', tokens: TOKENS_1M }])).toBeCloseTo(22.4, 6);
    expect(pricing.rowsFor(['gemini-3.1-pro-preview'])[0]?.long?.when).toBe('over 200K prompt tokens');
  });

  it('normalizes dotted Claude minor versions without guessing across nonexistent versions', () => {
    const dotted = pricing.rowFor('claude-sonnet-4.6');
    expect(dotted).not.toBeNull();
    expect(dotted).toEqual(pricing.rowFor('claude-sonnet-4-6'));
    expect(pricing.rowFor('claude-sonnet-4.99')).toBeNull();
  });
});
