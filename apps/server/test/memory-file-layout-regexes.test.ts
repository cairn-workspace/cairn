import { describe, expect, it } from 'vitest';
import { extractMemorySubjectKey } from '../src/services/memory/memory-conflict.js';
import {
  isStaleMemoryLine,
  STRIKETHROUGH_BULLET_RE,
  TRAILING_PUNCT_RE,
} from '../src/services/memory/memory-file-layout.js';

describe('unified memory regexes (#6361)', () => {
  it('treats strikethrough bullets with trailing annotations identically as superseded', () => {
    const annotated = '- ~~old rule: foo~~ [superseded] (invalidated 2026-12-23, replaced by: bar)';
    const plain = '- ~~old rule: foo~~';
    expect(STRIKETHROUGH_BULLET_RE.test(plain)).toBe(true);
    expect(STRIKETHROUGH_BULLET_RE.test(annotated)).toBe(true);
    expect(isStaleMemoryLine(annotated)).toBe(true);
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

  it('ignores leading date/temporal prefixes and non-subject URL/time/port/path colons when extracting subject keys', () => {
    const datedWithoutSubject = [
      '- 2026-12-29：以后排查 bug 要先看根因',
      '- 2026-12-29: rule A',
      '- **2026-12-29**：rule A',
      '- [2026-12-29]: rule A',
      '- (2026-12-29): rule A',
      '- 【2026-12-29】规则 A',
      '- （2026-12-29）：规则 A',
      '- 2026/12/29: rule A',
      '- 2026.12.29: rule A',
      '- 2026-12-29 10:30: rule A',
      '- 2026-12-29T10:30:00Z: rule A',
      '- 2026年12月29日：规则 A',
      '- 12月29日：规则 A',
      '- 12-29：规则 A',
      '- 2026-12：规则 A',
      '- 2026-12-29：参考 https://example.com 处理',
      '- 参考 https://example.com 处理',
      '- 2026-12-29：10:30 出现超时',
      '- 2026-12-29：禁止在 127.0.0.1:8787 暴露公网',
      '- 2026-12-29：根因在 apps/server/src/index.ts:42',
    ];
    for (const line of datedWithoutSubject) {
      expect(extractMemorySubjectKey(line), line).toBeNull();
    }

    expect(extractMemorySubjectKey('- 2026-12-29：Concurrency: capped at 4')).toBe('concurrency');
    expect(extractMemorySubjectKey('- [2026-12-29] 桌面后端：统一采用 cua-driver')).toBe(
      '桌面后端',
    );
    expect(extractMemorySubjectKey('- 【2026-12-29】Port: 8787')).toBe('port');
    expect(extractMemorySubjectKey('- 2026-12-29 Concurrency: capped at 4')).toBe('concurrency');
  });
});
