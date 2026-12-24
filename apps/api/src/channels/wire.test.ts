import { toText } from '@esim/domain';
import { describe, expect, it } from 'vitest';
import {
  amount,
  idNumber,
  idText,
  inOrder,
  parseJson,
  plainId,
  priceNumber,
  realEmail,
  shownName,
} from './wire.js';

describe('buyer details', () => {
  it.each([
    ['aina@example.com', 'aina@example.com'],
    [' aina+esim@mail.example.my ', 'aina+esim@mail.example.my'],
    ['a***a@example.com', null],
    ['***********r1@shopee.com', null],
    ['order-123@relay.lazada.com.my', null],
    ['x9f2@buyer.shopeemobile.com', null],
    ['delivery', null],
    ['', null],
    [null, null],
  ])('reads the email %j as %j', (value, expected) => {
    expect(realEmail(value)).toBe(expected);
  });

  it.each([
    ['Aina Rahman', 'Aina Rahman'],
    ['A****n', null],
    ['  ', null],
    [undefined, null],
  ])('reads the name %j as %j', (value, expected) => {
    expect(shownName(value)).toBe(expected);
  });
});

describe('wire values', () => {
  it('reads ids as text, and refuses numbers that lost digits', () => {
    expect(idText.parse(526170322294184)).toBe('526170322294184');
    expect(idText.parse('220810QSK8S7BX')).toBe('220810QSK8S7BX');
    expect(idText.safeParse(2 ** 53).success).toBe(false);
    expect(idText.safeParse('').success).toBe(false);
    expect(plainId.parse(526170322294184)).toBe('526170322294184');
    expect(plainId.safeParse('a b').success).toBe(false);
  });

  it('keeps every digit of a whole number that JavaScript cannot hold', () => {
    const json = parseJson('{"id":9007199254740993,"list":[-9007199254740995],"small":12,"price":17.28}');
    expect(json).toEqual({
      id: '9007199254740993',
      list: ['-9007199254740995'],
      small: 12,
      price: 17.28,
    });
    // Neither an amount nor an exponent is an id.
    expect(parseJson('[1e30,0.12345678901234567]')).toEqual([1e30, Number('0.12345678901234567')]);
    expect(() => parseJson('{')).toThrow(SyntaxError);
  });

  it('reads amounts exactly', () => {
    expect(toText(amount.parse(17.28))).toBe('17.28');
    expect(toText(amount.parse('-0.62'))).toBe('-0.62');
    expect(amount.safeParse('1,000.00').success).toBe(false);
  });

  it('writes prices and ids as JSON numbers', () => {
    const body = { price: priceNumber('17.2'), id: idNumber('43464493931'), seeded: idNumber('SHP-1') };
    expect(JSON.stringify(body)).toBe('{"price":17.20,"id":43464493931,"seeded":"SHP-1"}');
  });
});

it('inOrder runs one after the other', async () => {
  const log: string[] = [];
  const results = await inOrder([1, 2, 3], async (item) => {
    log.push(`start ${item}`);
    await Promise.resolve();
    log.push(`end ${item}`);
    return item * 2;
  });
  expect(results).toEqual([2, 4, 6]);
  expect(log).toEqual(['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3']);
});
