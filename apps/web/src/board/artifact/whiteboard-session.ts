import type { DesignVersionRecord } from '@cairn/shared';

export const WHITEBOARD_IDLE_MS = 1500;

export interface WhiteboardSave {
  content: string;
  sessionVersionId?: string;
}

export interface WhiteboardSessionIo {
  post: (save: WhiteboardSave) => Promise<DesignVersionRecord>;
  landed: (version: DesignVersionRecord, content: string) => void;
}

export type SceneReader = () => string | null;

export class WhiteboardSession {
  private readonly own = new Set<string>();
  private versionId: string | null = null;
  private savedSeq = 0;
  private lastSaved: string | null = null;
  private read: SceneReader | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending = false;
  private inFlight = false;
  private flushAfterFlight = false;

  constructor(private readonly io: WhiteboardSessionIo) {}

  owns(versionId: string | undefined): boolean {
    return versionId !== undefined && this.own.has(versionId);
  }

  get unsaved(): boolean {
    return this.pending || this.inFlight;
  }

  isAheadOf(seq: number): boolean {
    return this.unsaved || this.savedSeq > seq;
  }

  attach(read: SceneReader): void {
    this.read = read;
  }

  changed(): void {
    this.pending = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), WHITEBOARD_IDLE_MS);
  }

  flush(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.inFlight) {
      this.flushAfterFlight = true;
      return;
    }
    if (!this.pending || this.read === null) return;
    const content = this.read();
    this.pending = false;
    if (content === null || content === this.lastSaved) return;
    this.inFlight = true;
    this.io
      .post(this.versionId === null ? { content } : { content, sessionVersionId: this.versionId })
      .then(
        (version) => {
          this.versionId = version.id;
          this.savedSeq = version.seq;
          this.own.add(version.id);
          this.lastSaved = content;
          this.inFlight = false;
          this.io.landed(version, content);
        },
        () => {
          this.pending = true;
          this.inFlight = false;
        },
      )
      .finally(() => {
        if (!this.flushAfterFlight) return;
        this.flushAfterFlight = false;
        this.flush();
      });
  }
}
