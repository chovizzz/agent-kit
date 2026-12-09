import { describe, expect, it } from 'vitest';
import { KW_CONTRACT } from '../src/index.js';

describe('wiring', () => {
  it('exposes the contract version', () => {
    expect(KW_CONTRACT).toBe(1);
  });
});
