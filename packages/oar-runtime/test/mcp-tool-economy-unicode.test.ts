import { describe, expect, test } from 'vitest';
import { searchToolsBm25f, type ToolEconomyCandidate } from '../src/mcp/mcp-tool-economy.js';

const EMPTY_SCHEMA: Readonly<Record<string, unknown>> = {
  type: 'object',
  properties: {},
};

describe('searchToolsBm25f Unicode and CJK matching', () => {
  const tools: ToolEconomyCandidate[] = [
    {
      name: 'gmail_send_message',
      description: '使用 Gmail 发送电子邮件给收件人 📧',
      inputSchema: EMPTY_SCHEMA,
    },
    {
      name: 'calendarListEvents',
      description: 'List upcoming Google Calendar events and meetings',
      inputSchema: EMPTY_SCHEMA,
    },
    {
      name: 'cafe_menu_lookup',
      description: 'Search artisanal café espresso and pastry menu items',
      inputSchema: EMPTY_SCHEMA,
    },
    {
      name: 'korean_mail_sync',
      description: '사내 이메일 받은편지함을 동기화합니다',
      inputSchema: EMPTY_SCHEMA,
    },
    {
      name: 'russian_mail_sync',
      description: 'Синхронизация входящих сообщений и почта команды',
      inputSchema: EMPTY_SCHEMA,
    },
  ];

  test('matches a pure Chinese query against a Chinese tool description', () => {
    const results = searchToolsBm25f(tools, '发邮件');
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.name).toBe('gmail_send_message');
  });

  test('matches a mixed Chinese and English query', () => {
    const results = searchToolsBm25f(tools, 'gmail 发邮件');
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.name).toBe('gmail_send_message');
  });

  test('matches pure emoji and mixed emoji queries', () => {
    const emojiOnly = searchToolsBm25f(tools, '📧');
    expect(emojiOnly.length).toBeGreaterThan(0);
    expect(emojiOnly[0]?.name).toBe('gmail_send_message');

    const emojiMixed = searchToolsBm25f(tools, '发邮件 📧');
    expect(emojiMixed.length).toBeGreaterThan(0);
    expect(emojiMixed[0]?.name).toBe('gmail_send_message');
  });

  test('matches accented Latin, Korean, and Cyrillic queries', () => {
    const latin = searchToolsBm25f(tools, 'café');
    expect(latin.length).toBeGreaterThan(0);
    expect(latin[0]?.name).toBe('cafe_menu_lookup');

    const korean = searchToolsBm25f(tools, '이메일');
    expect(korean.length).toBeGreaterThan(0);
    expect(korean[0]?.name).toBe('korean_mail_sync');

    const cyrillic = searchToolsBm25f(tools, 'почта');
    expect(cyrillic.length).toBeGreaterThan(0);
    expect(cyrillic[0]?.name).toBe('russian_mail_sync');
  });

  test('preserves English camelCase and snake_case matching', () => {
    const camel = searchToolsBm25f(tools, 'calendar events');
    expect(camel.length).toBeGreaterThan(0);
    expect(camel[0]?.name).toBe('calendarListEvents');

    const snake = searchToolsBm25f(tools, 'send message');
    expect(snake.length).toBeGreaterThan(0);
    expect(snake[0]?.name).toBe('gmail_send_message');
  });
});
