const PROTOCOL_HEADER =
  /^\[(?:Forwarded verbatim from the owner|End of forwarded owner message|Briefing from the Coordinator)/i;
const BRACKET_ONLY = /^\[[^\]]*\]$/;
const NON_PROSE = /^(?:!\[|>)/;
const MAX_SUBJECT_LENGTH = 100;

export function commitSubjectViolation(subject: string): string | null {
  const text = subject.trim();
  if (text === '') return 'the commit subject is empty';
  if (PROTOCOL_HEADER.test(text) || BRACKET_ONLY.test(text))
    return `"${text}" is a protocol header, not a description of the change`;
  return null;
}

export function taskCommitSubject(input: {
  title?: string | null | undefined;
  prompt: string;
  sessionId: string;
}): string {
  const lines = [
    input.title ?? '',
    ...input.prompt.split(/\r\n|\r|\n/).filter((line) => !NON_PROSE.test(line.trim())),
  ]
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '' && commitSubjectViolation(line) === null);
  const chosen = lines[0] ?? `Cairn task ${input.sessionId}`;
  return chosen.length > MAX_SUBJECT_LENGTH
    ? `${chosen.slice(0, MAX_SUBJECT_LENGTH - 1)}…`
    : chosen;
}
