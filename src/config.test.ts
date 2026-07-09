import { describe, it, expect } from 'vitest';
import path from 'path';
import os from 'os';
import { getPrepOutputPath, getPrepOutputMetaPath } from './config.js';

describe('prep output paths', () => {
  const expectedDir = path.join(os.homedir(), '.cronito', 'prep-output');

  it('builds a .md path for a task id', () => {
    expect(getPrepOutputPath('abc123')).toBe(path.join(expectedDir, 'abc123.md'));
  });

  it('builds a .json meta path for a task id', () => {
    expect(getPrepOutputMetaPath('abc123')).toBe(path.join(expectedDir, 'abc123.json'));
  });
});
