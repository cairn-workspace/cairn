import fs from 'fs/promises';
import { signal } from 'nsh';
import os from 'os';
import {
  emptyHostFile,
  HOST_FILE,
  type HostFile,
  parseHostFile,
  serializeHostFile,
} from '../core/hosts.js';

const DATA_DIR = 'Library/Application Support/com.xiechimon.cairn';

export const hostFile = signal<HostFile>(emptyHostFile());
export const hostFileLoaded = signal(false);

function filePath(): string {
  return `${os.homedir()}/${DATA_DIR}/${HOST_FILE}`;
}

export async function loadHostFile(): Promise<HostFile> {
  let text: string | null = null;
  try {
    text = await fs.readFile(filePath(), 'utf8');
  } catch (error) {
    console.error(`host file read failed: ${filePath()}: ${String(error)}`);
    text = null;
  }
  const parsed = parseHostFile(text);
  hostFile.set(parsed);
  hostFileLoaded.set(true);
  return parsed;
}

let writing: Promise<void> = Promise.resolve();

export function saveHostFile(next: HostFile): Promise<void> {
  hostFile.set(next);
  writing = writing.then(async () => {
    const path = filePath();
    await fs.mkdir(`${os.homedir()}/${DATA_DIR}`, { recursive: true });
    const tmp = `${path}.tmp`;
    await fs.writeFile(tmp, serializeHostFile(next));
    await fs.rename(tmp, path);
  });
  return writing;
}

export async function updateHostFile(change: (file: HostFile) => HostFile): Promise<HostFile> {
  await writing;
  const current = await loadHostFile();
  const next = change(current);
  await saveHostFile(next);
  return next;
}
