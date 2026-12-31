import { describe, expect, test } from 'vitest';
import {
  sanitizeToolParameters,
  toolArraySchema,
  toolObjectSchema,
  toolStringSchema,
} from '../src/index.js';

describe('sanitizeToolParameters', () => {
  test('undefined and null inputSchema stay absent', () => {
    expect(sanitizeToolParameters(undefined)).toBeUndefined();
    expect(sanitizeToolParameters(null)).toBeUndefined();
  });

  test('keeps validating schema keywords and drops non-validating metadata keywords', () => {
    expect(
      sanitizeToolParameters({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        title: 'SendArgs',
        additionalProperties: false,
        required: ['to', 'subject'],
        properties: {
          to: { type: 'string', format: 'email', maxLength: 254, examples: ['a@b.c'] },
          subject: { type: 'string', minLength: 1, pattern: '^[^\\r\\n]+$' },
          body: { type: 'string', default: '' },
          count: { type: 'integer', minimum: 1, maximum: 50 },
          verbose: { type: 'boolean', default: false },
        },
      }),
    ).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['to', 'subject'],
      properties: {
        to: { type: 'string', maxLength: 254 },
        subject: { type: 'string', minLength: 1, pattern: '^[^\\r\\n]+$' },
        body: { type: 'string' },
        count: { type: 'integer', minimum: 1, maximum: 50 },
        verbose: { type: 'boolean' },
      },
    });
  });

  test('descriptions survive at every level', () => {
    expect(
      sanitizeToolParameters({
        type: 'object',
        description: 'Root.',
        properties: { q: { type: 'string', description: 'Query.' } },
      }),
    ).toEqual({
      type: 'object',
      description: 'Root.',
      properties: { q: { type: 'string', description: 'Query.' } },
    });
  });

  test('integer is kept, not rewritten', () => {
    expect(
      sanitizeToolParameters({ type: 'object', properties: { max: { type: 'integer' } } }),
    ).toEqual({ type: 'object', properties: { max: { type: 'integer' } } });
  });

  test('type unions pick the first non-null usable member', () => {
    expect(
      sanitizeToolParameters({
        type: 'object',
        properties: {
          a: { type: ['string', 'null'] },
          b: { type: ['null', 'integer'] },
          c: { type: ['null'] },
        },
      }),
    ).toEqual({
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'integer' }, c: { type: 'null' } },
    });
  });

  test('composites take their first object branch', () => {
    expect(
      sanitizeToolParameters({
        type: 'object',
        properties: {
          filter: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
          merged: { allOf: [{ type: 'object', properties: { x: { type: 'number' } } }] },
        },
      }),
    ).toEqual({
      type: 'object',
      properties: {
        filter: { type: 'string' },
        merged: { type: 'object', properties: { x: { type: 'number' } } },
      },
    });
  });

  test('missing type infers from properties, items, enum, or resolved local $ref, else string', () => {
    expect(
      sanitizeToolParameters({
        type: 'object',
        properties: {
          byProps: { properties: { a: { type: 'string' } } },
          byItems: { items: { type: 'number' } },
          byEnum: { enum: ['a', 'b'] },
          byRef: { $ref: '#/$defs/Thing' },
        },
        $defs: { Thing: { type: 'string' } },
      }),
    ).toEqual({
      type: 'object',
      properties: {
        byProps: { type: 'object', properties: { a: { type: 'string' } } },
        byItems: { type: 'array', items: { type: 'number' } },
        byEnum: { type: 'string', enum: ['a', 'b'] },
        byRef: { type: 'string' },
      },
    });
  });

  test('objects preserve additionalProperties and arrays always carry items', () => {
    expect(
      sanitizeToolParameters({
        type: 'object',
        properties: {
          bare: { type: 'object' },
          record: { type: 'object', additionalProperties: { type: 'string' } },
          empty: { type: 'object', properties: {} },
          list: { type: 'array' },
        },
      }),
    ).toEqual({
      type: 'object',
      properties: {
        bare: { type: 'object' },
        record: { type: 'object', additionalProperties: { type: 'string' } },
        empty: { type: 'object', properties: {} },
        list: { type: 'array', items: { type: 'string' } },
      },
    });
  });

  test('a property literally named __proto__ stays an own key', () => {
    const out = sanitizeToolParameters(
      JSON.parse(
        '{"type":"object","properties":{"__proto__":{"type":"string"},"safe":{"type":"number"}}}',
      ) as unknown,
    );
    const props = out?.properties as Record<string, unknown>;
    expect(Object.hasOwn(props, '__proto__')).toBe(true);
    expect(Reflect.get(props, '__proto__')).toEqual({ type: 'string' });
    expect(props.safe).toEqual({ type: 'number' });
  });

  test('non-object nodes and tuple items degrade to a string leaf', () => {
    expect(
      sanitizeToolParameters({
        type: 'object',
        properties: { bool: true, tuple: { type: 'array', items: [{ type: 'string' }] } },
      }),
    ).toEqual({
      type: 'object',
      properties: {
        bool: { type: 'string' },
        tuple: { type: 'array', items: { type: 'string' } },
      },
    });
  });

  test('a non-object root collapses to a bare object schema', () => {
    expect(sanitizeToolParameters({ type: 'string' })).toEqual({ type: 'object' });
    expect(sanitizeToolParameters('nonsense')).toEqual({ type: 'object' });
    expect(sanitizeToolParameters(42)).toEqual({ type: 'object' });
  });

  test('required keeps only string entries', () => {
    expect(
      sanitizeToolParameters({
        type: 'object',
        required: ['a', 1, null],
        properties: { a: { type: 'string' } },
      }),
    ).toEqual({
      type: 'object',
      required: ['a'],
      properties: { a: { type: 'string' } },
    });
  });
});

describe('tool-parameters mutation coverage', () => {
  test('builders construct string, array, and object schemas', () => {
    expect(toolStringSchema('name')).toEqual({ type: 'string', description: 'name' });
    expect(toolArraySchema({ type: 'string' }, 'tags')).toEqual({
      type: 'array',
      items: { type: 'string' },
      description: 'tags',
    });
    expect(toolObjectSchema({ a: { type: 'string' } })).toEqual({
      type: 'object',
      properties: { a: { type: 'string' } },
    });
    expect(toolObjectSchema({ a: { type: 'string' } }, ['a'])).toEqual({
      type: 'object',
      properties: { a: { type: 'string' } },
      required: ['a'],
    });
  });

  test('decodes ~0/~1 JSON pointers, resolves root # ref, preserves ref/composite description precedence, and infers integer enums', () => {
    const out = sanitizeToolParameters({
      $defs: { 'a/b~c': { type: 'integer', minimum: 1, description: 'inner' } },
      type: 'object',
      properties: {
        escaped: { $ref: '#/$defs/a~1b~0c', description: 'outer' },
        selfRoot: { $ref: '#' },
        keepChildDesc: { description: 'parent', oneOf: [{ type: 'string', description: 'child' }] },
        enumInt: { enum: [1, 2] },
        badStrLen: { type: 'string', minLength: -1, maxLength: 1.5 },
      },
    });
    expect(out?.properties).toMatchObject({
      escaped: { type: 'integer', minimum: 1, description: 'outer' },
      keepChildDesc: { type: 'string', description: 'child' },
      enumInt: { type: 'integer', enum: [1, 2] },
      badStrLen: { type: 'string' },
    });
    expect((out?.properties as Record<string, { type?: string }> | undefined)?.selfRoot?.type).toBe(
      'object',
    );
  });

  test('caps recursion depth at MAX_DEPTH', () => {
    let deep: Record<string, unknown> = { type: 'integer' };
    for (let i = 0; i < 40; i += 1) deep = { type: 'object', properties: { nested: deep } };
    let cur: unknown = sanitizeToolParameters(deep);
    let depth = 0;
    while (typeof cur === 'object' && cur !== null && 'properties' in cur) {
      cur = (cur as { properties: { nested: unknown } }).properties.nested;
      depth += 1;
    }
    expect(depth).toBe(33);
    expect(cur).toEqual({ type: 'string' });
  });
});
