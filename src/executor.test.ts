import { describe, it, expect } from 'vitest';
import { buildHeadlessPromptCommand } from './executor.js';

describe('buildHeadlessPromptCommand', () => {
  it('wraps the prompt in single quotes with model and allowedTools flags', () => {
    const command = buildHeadlessPromptCommand('say hi', 'sonnet', 'Bash Read');
    expect(command).toBe(`claude -p 'say hi' --model sonnet --allowedTools "Bash Read"`);
  });

  it('escapes embedded single quotes in the prompt', () => {
    const command = buildHeadlessPromptCommand("it's due", 'sonnet', 'Bash Read');
    expect(command).toBe(`claude -p 'it'\\''s due' --model sonnet --allowedTools "Bash Read"`);
  });
});
