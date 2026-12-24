import { describe, expect, test } from 'vitest';
import { normalizeBrowserSecretOrigin } from '../src/services/machines/browser-vault.js';

describe('normalizeBrowserSecretOrigin', () => {
  test.each([
    ['http://localhost:3000/login', 'http://localhost:3000'],
    ['http://127.0.0.1:3000/login', 'http://127.0.0.1:3000'],
    ['http://127.0.0.2:3000/login', 'http://127.0.0.2:3000'],
    ['http://[::1]:3000/login', 'http://[::1]:3000'],
    ['http://[::ffff:127.0.0.1]:3000/login', 'http://[::ffff:7f00:1]:3000'],
    ['http://app.localhost:3000/login', 'http://app.localhost:3000'],
    ['https://cairn.example.com/login', 'https://cairn.example.com'],
    ['http://cairn.example.com/login', null],
    ['http://192.168.1.10:3000/login', null],
    ['http://[::ffff:10.0.0.1]:3000/login', null],
  ])('normalizeBrowserSecretOrigin(%s) = %s', (raw, expected) => {
    expect(normalizeBrowserSecretOrigin(raw)).toBe(expected);
  });
});
