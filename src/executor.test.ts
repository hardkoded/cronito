import { describe, it, expect } from 'vitest';
import path from 'path';
import os from 'os';
import { buildHeadlessPromptCommand, augmentPathForHeadlessClaude } from './executor.js';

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

describe('augmentPathForHeadlessClaude', () => {
  // cron's own PATH is famously minimal (often just /usr/bin:/bin), so a
  // headless `claude -p` invocation would fail with "command not found" if
  // claude lives somewhere cron never looks — e.g. ~/.local/bin, where
  // `claude` is commonly installed. This prepends the common global
  // install locations without hardcoding any specific user's home directory.
  it('prepends common global install dirs ahead of the existing PATH', () => {
    const result = augmentPathForHeadlessClaude('/usr/bin:/bin');
    const localBin = path.join(os.homedir(), '.local', 'bin');

    expect(result).toBe(`${localBin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`);
  });

  it('does not duplicate a dir already present in the existing PATH', () => {
    const localBin = path.join(os.homedir(), '.local', 'bin');
    const result = augmentPathForHeadlessClaude(`/usr/bin:${localBin}`);

    expect(result.split(path.delimiter).filter((p) => p === localBin)).toHaveLength(1);
  });

  it('handles an undefined PATH', () => {
    const localBin = path.join(os.homedir(), '.local', 'bin');
    expect(augmentPathForHeadlessClaude(undefined)).toBe(`${localBin}:/opt/homebrew/bin:/usr/local/bin`);
  });
});
