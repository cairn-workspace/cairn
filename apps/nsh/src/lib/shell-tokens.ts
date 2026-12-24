export interface ShellToken {
  kind: "program" | "argument" | "operator" | "space";
  text: string;
}

const TOKEN = /(\s+)|(&&|\|\||\|&|;;|[|;&<>]+)|((?:'[^']*(?:'|$)|"(?:[^"\\]|\\.)*(?:"|$)|\\.|[^\s|;&<>'"\\])+|\\)/g;

export function shellTokens(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let expectsProgram = true;
  for (const [text, space, operator] of command.matchAll(TOKEN)) {
    if (space) {
      if (space.includes("\n")) expectsProgram = true;
      tokens.push({ kind: "space", text });
    } else if (operator) {
      expectsProgram = !/[<>]/.test(operator);
      tokens.push({ kind: "operator", text });
    } else {
      const program = expectsProgram && !/^\w+=/.test(text);
      if (program) expectsProgram = false;
      tokens.push({ kind: program ? "program" : "argument", text });
    }
  }
  return tokens;
}
