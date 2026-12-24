export interface MachineSubtitleInput {
  title: string;
  spec?: string | null;
  hostname?: string | null;
  id?: string | null;
}

export function machineSubtitleLine(input: MachineSubtitleInput): string {
  const spec = input.spec?.trim() ?? '';
  if (spec !== '') return spec;

  const titleKey = input.title.trim().toLowerCase();
  const hostname = input.hostname?.trim() ?? '';
  if (hostname !== '') {
    return hostname.toLowerCase() === titleKey ? '' : hostname;
  }

  const id = input.id?.trim() ?? '';
  if (id !== '' && id.toLowerCase() !== titleKey) {
    return id;
  }

  return '';
}
