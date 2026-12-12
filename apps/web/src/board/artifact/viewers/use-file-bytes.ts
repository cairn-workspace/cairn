import { useQuery } from '@tanstack/react-query';
import { fetchWithSession } from '../../../api/auth.js';

async function fetchBytes(src: string): Promise<ArrayBuffer> {
  const res = src.startsWith('data:') ? await fetch(src) : await fetchWithSession(src);
  if (!res.ok) throw new Error(`file read failed: ${res.status}`);
  return res.arrayBuffer();
}

export function fileBytesQueryKey(src: string): readonly unknown[] {
  return ['attachment-bytes', src];
}

export function useFileBytes(src: string) {
  return useQuery({
    queryKey: fileBytesQueryKey(src),
    queryFn: () => fetchBytes(src),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
}
