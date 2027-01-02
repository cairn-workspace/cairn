import { describe, expect, test } from 'vitest';
import {
  formatServerConnectUrl,
  parseServerUrlFile,
  SERVER_URL_FILE_NAME,
} from '../src/tools/server-url-file.js';

describe('server-url-file', () => {
  test('exposes canonical server-url filename', () => {
    expect(SERVER_URL_FILE_NAME).toBe('server-url');
  });

  test('formatServerConnectUrl normalizes wildcard, IPv4, IPv6, and hostnames', () => {
    expect(formatServerConnectUrl('', 8787)).toBe('http://127.0.0.1:8787');
    expect(formatServerConnectUrl('   ', 8787)).toBe('http://127.0.0.1:8787');
    expect(formatServerConnectUrl('0.0.0.0', 33557)).toBe('http://127.0.0.1:33557');
    expect(formatServerConnectUrl('127.0.0.1', 8787)).toBe('http://127.0.0.1:8787');
    expect(formatServerConnectUrl('localhost', 9000)).toBe('http://localhost:9000');
    expect(formatServerConnectUrl('::', 8787)).toBe('http://[::1]:8787');
    expect(formatServerConnectUrl('::1', 8787)).toBe('http://[::1]:8787');
    expect(formatServerConnectUrl('[::1]', 8787)).toBe('http://[::1]:8787');
    expect(formatServerConnectUrl('fe80::1', 8787)).toBe('http://[fe80::1]:8787');
  });

  test('parseServerUrlFile validates scheme and normalizes paths and trailing slashes', () => {
    expect(parseServerUrlFile('')).toBeNull();
    expect(parseServerUrlFile('   \n  ')).toBeNull();
    expect(parseServerUrlFile('not-a-url')).toBeNull();
    expect(parseServerUrlFile('ftp://127.0.0.1:8787')).toBeNull();
    expect(parseServerUrlFile('file:///tmp/cairn')).toBeNull();
    expect(parseServerUrlFile('http://127.0.0.1:8787\n')).toBe('http://127.0.0.1:8787');
    expect(parseServerUrlFile('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787');
    expect(parseServerUrlFile('https://cairn.example:8443/')).toBe('https://cairn.example:8443');
    expect(parseServerUrlFile('https://cairn.example/api/')).toBe('https://cairn.example/api');
    expect(parseServerUrlFile('http://[::1]:33557/base')).toBe('http://[::1]:33557/base');
  });
});
