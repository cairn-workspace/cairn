import type { DesignVersionRecord } from '@cairn/shared';

export const EDIT_IDLE_MS = 1500;
export const EDIT_RETRY_BASE_MS = 2000;
export const EDIT_MAX_RETRIES = 3;

export interface EditSave {
  content: string;
  sessionVersionId?: string;
}

export interface EditSessionIo {
  post: (save: EditSave) => Promise<DesignVersionRecord>;
  landed: (version: DesignVersionRecord, content: string) => void;
  settled?: () => void;
}

export type ContentReader = () => string | null;

export class EditSession {
  private readonly own = new Set<string>();
  private versionId: string | null = null;
  private savedSeq = 0;
  private lastSaved: string | null = null;
  private read: ContentReader | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending = false;
  private inFlight = false;
  private flushAfterFlight = false;
  private retryCount = 0;
  private disposed = false;

  constructor(private readonly io: EditSessionIo) {}

  owns(versionId: string | undefined): boolean {
    return versionId !== undefined && this.own.has(versionId);
  }

  get unsaved(): boolean {
    return this.pending || this.inFlight;
  }

  isAheadOf(seq: number): boolean {
    return this.unsaved || this.savedSeq > seq;
  }

  attach(read: ContentReader): void {
    this.read = read;
  }

  changed(): void {
    if (this.disposed) return;
    this.pending = true;
    this.retryCount = 0;
    this.schedule(EDIT_IDLE_MS);
  }

  activate(): void {
    this.disposed = false;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimer();
    if (this.inFlight) {
      if (this.pending) this.flushAfterFlight = true;
      return;
    }
    if (this.pending) this.flush();
  }

  flush(): void {
    this.clearTimer();
    if (this.inFlight) {
      this.flushAfterFlight = true;
      return;
    }
    if (!this.pending || this.read === null) return;
    const content = this.read();
    this.pending = false;
    if (content === null || content === this.lastSaved) {
      this.retryCount = 0;
      return;
    }
    this.inFlight = true;
    let failed = false;
    this.io
      .post(this.versionId === null ? { content } : { content, sessionVersionId: this.versionId })
      .then(
        (version) => {
          this.versionId = version.id;
          this.savedSeq = version.seq;
          this.own.add(version.id);
          this.lastSaved = content;
          this.retryCount = 0;
          this.inFlight = false;
          this.io.landed(version, content);
        },
        () => {
          failed = true;
          this.inFlight = false;
          if (this.disposed) {
            this.pending = false;
            this.flushAfterFlight = false;
            return;
          }
          if (this.retryCount < EDIT_MAX_RETRIES) {
            this.pending = true;
            this.retryCount += 1;
            const delayMs = EDIT_RETRY_BASE_MS * 2 ** (this.retryCount - 1);
            this.schedule(delayMs);
            return;
          }
          this.retryCount = 0;
          if (!this.pending) this.io.settled?.();
        },
      )
      .finally(() => {
        if (!this.flushAfterFlight) return;
        this.flushAfterFlight = false;
        if (!failed) this.flush();
      });
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(delayMs: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, delayMs);
  }
}
