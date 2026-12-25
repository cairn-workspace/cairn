import { describe, expect, it } from 'vitest';
import { extractMemorySubjectKey } from '../src/services/memory/memory-conflict.js';
import {
  isStaleMemoryLine,
  STALE_MEMORY_MARKER_RE,
  STRIKETHROUGH_BULLET_RE,
  TRAILING_PUNCT_RE,
} from '../src/services/memory/memory-file-layout.js';

describe('unified memory regexes (#6361)', () => {
  it('treats strikethrough bullets with trailing annotations identically as superseded', () => {
    const annotated = '- ~~old rule: foo~~ [superseded] (invalidated 2026-12-23, replaced by: bar)';
    const plain = '- ~~old rule: foo~~';
    expect(STRIKETHROUGH_BULLET_RE.test(plain)).toBe(true);
    expect(STRIKETHROUGH_BULLET_RE.test(annotated)).toBe(true);
    expect(STALE_MEMORY_MARKER_RE.test(annotated)).toBe(true);
    expect(extractMemorySubjectKey(annotated)).toBeNull();
    expect(extractMemorySubjectKey(plain)).toBeNull();
    expect('hello。；.'.replace(TRAILING_PUNCT_RE, '')).toBe('hello');
  });

  it('distinguishes active supersession policies from stale entries (#7023)', () => {
    // Active supersession lines MUST be preserved
    expect(isStaleMemoryLine('桌面自动化统一采用 cua-driver，已废弃旧方案 agent-desktop。')).toBe(
      false,
    );
    expect(isStaleMemoryLine('- 桌面后端: 统一采用 cua-driver，已废弃旧方案 agent-desktop。')).toBe(
      false,
    );
    expect(isStaleMemoryLine('- 旧接口不再使用，改为 /api/v2')).toBe(false);
    expect(isStaleMemoryLine('- 旧方案已过时，现用 v2 架构')).toBe(false);
    expect(isStaleMemoryLine('- 旧方案已废弃，switched to cua-driver')).toBe(false);
    expect(isStaleMemoryLine('- 旧方案已废弃，replaced agent-desktop with cua-driver')).toBe(false);
    expect(isStaleMemoryLine('- 旧方案已废弃，migrated to postgres')).toBe(false);
    expect(
      extractMemorySubjectKey('- 桌面后端: 统一采用 cua-driver，已废弃旧方案 agent-desktop。'),
    ).toBe('桌面后端');

    // Explicit bracketed tags and strikethrough bullets are ALWAYS stale
    expect(isStaleMemoryLine('- [deprecated] use agent-desktop')).toBe(true);
    expect(isStaleMemoryLine('- [deprecated] 桌面自动化统一采用 cua-driver')).toBe(true);
    expect(isStaleMemoryLine('- [stale] old endpoint')).toBe(true);
    expect(isStaleMemoryLine('- [superseded] old policy')).toBe(true);
    expect(isStaleMemoryLine('- [已废弃] 改用新方案')).toBe(true);
    expect(isStaleMemoryLine('- [已过时] 现用新方案')).toBe(true);
    expect(isStaleMemoryLine('- [不再使用] 切换到新端口')).toBe(true);
    expect(isStaleMemoryLine('- ~~use agent-desktop~~')).toBe(true);

    // Unbracketed Chinese deprecation markers WITHOUT active clause MUST be stale
    expect(isStaleMemoryLine('- 旧方案已废弃')).toBe(true);
    expect(isStaleMemoryLine('- 老端口 8080 不再使用')).toBe(true);
    expect(isStaleMemoryLine('- 旧网关已过时')).toBe(true);
    expect(isStaleMemoryLine('- 旧方案已废弃，禁止使用旧端口 8080')).toBe(true);
    expect(extractMemorySubjectKey('- 老端口: 8080 不再使用')).toBeNull();
  });
});
