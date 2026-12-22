function varint(bytes: Uint8Array, at: number): [value: number, next: number] {
  let value = 0;
  let scale = 1;
  for (let next = at; next < bytes.length; next += 1) {
    const byte = bytes[next] ?? 0;
    value += (byte & 0x7f) * scale;
    if (byte < 0x80) return [value, next + 1];
    scale *= 128;
  }
  return [value, bytes.length];
}

function* fields(bytes: Uint8Array): Generator<[field: number, value: number | Uint8Array]> {
  let at = 0;
  while (at < bytes.length) {
    const [key, start] = varint(bytes, at);
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (wire === 0) {
      const [value, next] = varint(bytes, start);
      yield [field, value];
      at = next;
    } else if (wire === 2) {
      const [length, body] = varint(bytes, start);
      yield [field, bytes.subarray(body, body + length)];
      at = body + length;
    } else if (wire === 1) at = start + 8;
    else if (wire === 5) at = start + 4;
    else return;
  }
}

export function bytesField(bytes: Uint8Array, wanted: number): Uint8Array | undefined {
  for (const [field, value] of fields(bytes))
    if (field === wanted && typeof value !== 'number') return value;
  return undefined;
}

export function numberField(bytes: Uint8Array, wanted: number): number | undefined {
  for (const [field, value] of fields(bytes))
    if (field === wanted && typeof value === 'number') return value;
  return undefined;
}

export function packedNumbers(bytes: Uint8Array, wanted: number): number[] {
  const numbers: number[] = [];
  for (const [field, value] of fields(bytes)) {
    if (field !== wanted) continue;
    if (typeof value === 'number') numbers.push(value);
    else
      for (let at = 0; at < value.length; ) {
        const [number, next] = varint(value, at);
        numbers.push(number);
        at = next;
      }
  }
  return numbers;
}
