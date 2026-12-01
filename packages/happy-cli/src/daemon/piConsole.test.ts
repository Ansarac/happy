import { describe, expect, it } from 'vitest';

import { buildPiConsoleCommand, isSamePiDirectory } from './piConsole';

describe('buildPiConsoleCommand', () => {
  it('opens a titled window in the directory, running pi through cmd /c', () => {
    expect(buildPiConsoleCommand('C:\\My Work\\a&b', ['--happy', '--model', 'openai/gpt-5', '--thinking', 'high']))
      .toBe('start "pi (Happy)" /D "C:\\My Work\\a&b" cmd /d /c pi --happy --model openai/gpt-5 --thinking high');
  });

  it('quotes an argument with spaces or cmd metacharacters', () => {
    expect(buildPiConsoleCommand('C:\\w', ['--happy', '-e', 'C:\\dev tools\\pi&x\\index.ts']))
      .toBe('start "pi (Happy)" /D "C:\\w" cmd /d /c pi --happy -e "C:\\dev tools\\pi&x\\index.ts"');
  });

  it('refuses a double quote', () => {
    expect(() => buildPiConsoleCommand('C:\\w" & calc & "', ['--happy'])).toThrow('double quote');
    expect(() => buildPiConsoleCommand('C:\\w', ['--happy', 'a"b'])).toThrow('double quote');
  });
});

describe('isSamePiDirectory', () => {
  it('ignores case, slash direction and a trailing separator', () => {
    expect(isSamePiDirectory('c:/Work/Project/', 'C:\\work\\project')).toBe(true);
  });

  it('tells different folders apart', () => {
    expect(isSamePiDirectory('C:\\work\\project2', 'C:\\work\\project')).toBe(false);
  });
});
