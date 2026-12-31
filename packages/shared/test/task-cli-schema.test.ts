import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSchemaPromptInstruction,
  parseOutputSchema,
  validateAgainstSchema,
} from '../src/node/task-cli/schema.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('parseOutputSchema and buildSchemaPromptInstruction', () => {
  it('parses inline JSON objects and schema files while rejecting empty, invalid, and non-object inputs', () => {
    expect(parseOutputSchema('  {"type":"object"}  ')).toEqual({ type: 'object' });

    const dir = mkdtempSync(join(tmpdir(), 'cairn-schema-'));
    tempDirs.push(dir);
    const schemaPath = join(dir, 'out.json');
    writeFileSync(schemaPath, JSON.stringify({ type: 'object', required: ['ok'] }), 'utf8');
    expect(parseOutputSchema(schemaPath)).toEqual({ type: 'object', required: ['ok'] });

    expect(() => parseOutputSchema('   ')).toThrow(/cannot be empty/);
    expect(() => parseOutputSchema('{bad')).toThrow(/Invalid JSON schema/);
    expect(() => parseOutputSchema('[]')).toThrow(/must be a JSON object/);
    expect(() => parseOutputSchema('null')).toThrow(/must be a JSON object/);

    const prompt = buildSchemaPromptInstruction({ type: 'object' });
    expect(prompt).toContain('```json');
    expect(prompt).toContain('"type": "object"');
  });
});

describe('validateAgainstSchema', () => {
  it('extracts JSON from raw text, last valid fenced block, and brace-delimited prose', () => {
    expect(validateAgainstSchema({ type: 'object' }, '   ')).toEqual({
      valid: false,
      parsed: null,
      errors: ['Output is empty'],
    });
    expect(validateAgainstSchema({ type: 'object' }, 'no json here')).toEqual({
      valid: false,
      parsed: null,
      errors: ['Output does not contain valid JSON'],
    });
    expect(validateAgainstSchema({ type: 'object' }, 'prefix {bad} suffix')).toEqual({
      valid: false,
      parsed: null,
      errors: ['Output does not contain valid JSON'],
    });

    const multiFence = '```json\n{"step":1}\n```\ntext\n```json\n{"step":2}\n```';
    expect(validateAgainstSchema({ type: 'object' }, multiFence)).toEqual({
      valid: true,
      parsed: { step: 2 },
      errors: [],
    });

    expect(validateAgainstSchema({ type: 'object' }, 'Result: {"ok":true} done')).toEqual({
      valid: true,
      parsed: { ok: true },
      errors: [],
    });
  });

  it('validates primitive types, union types, const, enum, string, numeric, and array bounds', () => {
    expect(validateAgainstSchema({ const: { a: 1 } }, '{"a":1}').valid).toBe(true);
    expect(validateAgainstSchema({ const: { a: 1 } }, '{"a":2}').errors[0]).toContain('must equal');

    expect(validateAgainstSchema({ enum: ['a', 'b'] }, '"b"').valid).toBe(true);
    expect(validateAgainstSchema({ enum: ['a', 'b'] }, '"c"').errors[0]).toContain(
      'must be one of',
    );

    expect(validateAgainstSchema({ type: 'null' }, 'null').valid).toBe(true);
    expect(validateAgainstSchema({ type: 'null' }, '0').valid).toBe(false);
    expect(validateAgainstSchema({ type: 'integer' }, '3').valid).toBe(true);
    expect(validateAgainstSchema({ type: 'integer' }, '3.5').valid).toBe(false);
    expect(
      validateAgainstSchema({ type: 'number', minimum: 1, maximum: 5 }, '0').errors[0],
    ).toContain('>= 1');
    expect(
      validateAgainstSchema({ type: 'number', minimum: 1, maximum: 5 }, '6').errors[0],
    ).toContain('<= 5');
    expect(
      validateAgainstSchema({ type: 'string', minLength: 2, maxLength: 4 }, '"a"').errors[0],
    ).toContain('>= 2');
    expect(
      validateAgainstSchema({ type: 'string', minLength: 2, maxLength: 4 }, '"abcde"').errors[0],
    ).toContain('<= 4');
    expect(validateAgainstSchema({ type: ['string', 'null'] }, 'null').valid).toBe(true);
    expect(validateAgainstSchema({ type: ['string', 'null'] }, '42').errors[0]).toContain(
      'string|null',
    );

    const arrSchema = { type: 'array', minItems: 1, maxItems: 2, items: { type: 'integer' } };
    expect(validateAgainstSchema(arrSchema, '[1,2]').valid).toBe(true);
    expect(validateAgainstSchema(arrSchema, '[]').errors[0]).toContain('>= 1 items');
    expect(validateAgainstSchema(arrSchema, '[1,2,3]').errors[0]).toContain('<= 2 items');
    expect(validateAgainstSchema(arrSchema, '[1,"x"]').errors[0]).toContain(
      '$[1]: expected integer',
    );
  });

  it('validates object required keys, nested properties, additionalProperties: false, anyOf, and oneOf', () => {
    const objSchema = {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'integer' } },
      additionalProperties: false,
    };
    expect(validateAgainstSchema(objSchema, '{"id":1}').valid).toBe(true);
    expect(validateAgainstSchema(objSchema, '{}').errors).toContain(
      '$: missing required property "id"',
    );
    expect(validateAgainstSchema(objSchema, '{"id":1,"extra":true}').errors).toContain(
      '$: unexpected property "extra"',
    );
    expect(validateAgainstSchema(objSchema, '{"id":"bad"}').errors).toContain(
      '$.id: expected integer',
    );

    const anyOfSchema = { anyOf: [{ type: 'string' }, { type: 'integer' }] };
    expect(validateAgainstSchema(anyOfSchema, '"ok"').valid).toBe(true);
    expect(validateAgainstSchema(anyOfSchema, 'true').errors[0]).toContain('anyOf');

    const oneOfSchema = {
      oneOf: [
        { type: 'number', minimum: 0 },
        { type: 'number', maximum: 10 },
      ],
    };
    expect(validateAgainstSchema(oneOfSchema, '20').valid).toBe(true);
    expect(validateAgainstSchema(oneOfSchema, '5').errors[0]).toContain('exactly one oneOf');
    expect(validateAgainstSchema(oneOfSchema, '"nope"').errors[0]).toContain('exactly one oneOf');
  });
});
