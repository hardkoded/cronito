import { describe, it, expect } from 'vitest';
import path from 'path';
import os from 'os';
import { buildHeadlessPromptArgs, augmentPathForHeadlessClaude } from './executor.js';

describe('buildHeadlessPromptArgs', () => {
  // An argv array (passed to execFile, never a shell) rather than a shell
  // command string: model/allowedTools come from task config a user could
  // set via `cronito add`/`edit`, and no amount of quoting a shell *string*
  // is as safe as never invoking a shell for these args in the first place.
  it('returns the claude CLI args in order, unmodified', () => {
    const args = buildHeadlessPromptArgs('say hi', 'sonnet', 'Bash Read');
    expect(args).toEqual(['-p', 'say hi', '--model', 'sonnet', '--allowedTools', 'Bash Read']);
  });

  it('passes through shell metacharacters verbatim, since there is no shell to escape from', () => {
    const args = buildHeadlessPromptArgs('say hi', 'sonnet; rm -rf ~', 'Bash Read" && rm -rf ~ #');
    expect(args).toEqual(['-p', 'say hi', '--model', 'sonnet; rm -rf ~', '--allowedTools', 'Bash Read" && rm -rf ~ #']);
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
