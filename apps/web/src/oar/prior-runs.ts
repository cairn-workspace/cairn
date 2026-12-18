import type { OarSessionRecordsResponse, StreamRecord } from '@cairn/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { OarApiError, type ReadOarSessionRecordsOptions, readOarSessionRecords } from './api.js';
import { NEWEST_PAGE_RECORDS } from './newest-page.js';
import {
  displayItemOfStreamRecord,
  mergeStreamRecords,
  type OarStreamDisplayItem,
} from './stream-model.js';

export type ReadSessionRecords = (
  sessionId: string,
  options: ReadOarSessionRecordsOptions,
) => Promise<OarSessionRecordsResponse>;

export interface PriorRun {
  sessionId: string;
  items: OarStreamDisplayItem[];
}

export interface PriorRunsHandle {
  runs: readonly PriorRun[];
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  loadMore: () => Promise<void>;
}

interface Cursor {
  runIndex: number;
  beforeSeq: number | null;
}

const EMPTY_RECORDS: ReadonlyMap<string, StreamRecord[]> = new Map();

export function usePriorRuns({
  sessionIds,
  ready,
  read = readOarSessionRecords,
}: {
  sessionIds: readonly string[];
  ready: boolean;
  read?: ReadSessionRecords | undefined;
}): PriorRunsHandle {
  const listKey = sessionIds.join('\n');
  const [records, setRecords] = useState(EMPTY_RECORDS);
  const [cursor, setCursor] = useState<Cursor>({
    runIndex: sessionIds.length - 1,
    beforeSeq: null,
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recordsRef = useRef(records);
  recordsRef.current = records;
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;
  const inFlightRef = useRef(false);
  const generationRef = useRef(0);
  const sessionIdsRef = useRef(sessionIds);
  sessionIdsRef.current = sessionIds;

  useEffect(() => {
    generationRef.current += 1;
    inFlightRef.current = false;
    const runCount = listKey === '' ? 0 : listKey.split('\n').length;
    const reset: Cursor = { runIndex: runCount - 1, beforeSeq: null };
    cursorRef.current = reset;
    recordsRef.current = EMPTY_RECORDS;
    setRecords(EMPTY_RECORDS);
    setCursor(reset);
    setLoading(false);
    setError(null);
  }, [listKey]);

  const loadMore = useCallback(async (): Promise<void> => {
    const at = cursorRef.current;
    const sessionId = sessionIdsRef.current[at.runIndex];
    if (inFlightRef.current || sessionId === undefined) return;
    const generation = generationRef.current;
    inFlightRef.current = true;
    setLoading(true);
    setError(null);
    let next: Cursor = at;
    try {
      const response = await read(sessionId, {
        viewKind: 'worker',
        limit: NEWEST_PAGE_RECORDS,
        ...(at.beforeSeq === null ? {} : { beforeSeq: at.beforeSeq }),
      });
      if (generation !== generationRef.current) return;
      const page = response.records.filter((record) => record.sessionId === sessionId);
      const merged = mergeStreamRecords(recordsRef.current.get(sessionId) ?? [], page);
      const updated = new Map(recordsRef.current);
      updated.set(sessionId, merged);
      recordsRef.current = updated;
      setRecords(updated);
      const earliest = merged[0]?.globalSeq;
      next =
        response.nextBeforeSeq !== null && page.length > 0 && earliest !== undefined
          ? { runIndex: at.runIndex, beforeSeq: earliest }
          : { runIndex: at.runIndex - 1, beforeSeq: null };
    } catch (failure) {
      if (generation !== generationRef.current) return;
      if (failure instanceof OarApiError && failure.status === 404) {
        next = { runIndex: at.runIndex - 1, beforeSeq: null };
      } else {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      if (generation === generationRef.current) {
        inFlightRef.current = false;
        cursorRef.current = next;
        setCursor(next);
        setLoading(false);
      }
    }
  }, [read]);

  const untouched =
    cursor.runIndex === sessionIds.length - 1 && cursor.beforeSeq === null && records.size === 0;
  useEffect(() => {
    if (ready && untouched && error === null && sessionIds.length > 0) void loadMore();
  }, [ready, untouched, error, sessionIds.length, loadMore]);

  const itemCache = useRef(new WeakMap<StreamRecord, OarStreamDisplayItem>());
  const runs = useMemo(
    () =>
      sessionIds.flatMap((sessionId): PriorRun[] => {
        const loaded = records.get(sessionId);
        if (loaded === undefined || loaded.length === 0) return [];
        const items = loaded.map((record) => {
          let item = itemCache.current.get(record);
          if (item === undefined) {
            item = displayItemOfStreamRecord(record);
            itemCache.current.set(record, item);
          }
          return item;
        });
        return [{ sessionId, items }];
      }),
    [sessionIds, records],
  );

  return { runs, hasMore: cursor.runIndex >= 0, loading, error, loadMore };
}
