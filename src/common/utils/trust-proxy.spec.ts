import { parseTrustProxy } from './trust-proxy.js';

describe('parseTrustProxy', () => {
  it('defaults to trusting no proxy', () => {
    expect(parseTrustProxy(undefined)).toBe(0);
  });

  it.each([
    ['0', 0],
    [' 1 ', 1],
    ['10', 10],
  ])('reads %j as a number of proxies', (value, expected) => {
    expect(parseTrustProxy(value)).toBe(expected);
  });

  it('reads a list of addresses, subnets and named ranges', () => {
    expect(
      parseTrustProxy('10.0.0.0/8, 192.168.1.4 ,loopback, fd00::/8'),
    ).toEqual(['10.0.0.0/8', '192.168.1.4', 'loopback', 'fd00::/8']);
  });

  it('refuses to trust every proxy', () => {
    expect(() => parseTrustProxy('true')).toThrow('spoof');
  });

  it.each([
    '11',
    'false',
    'not-an-ip',
    '10.0.0.0/33',
    '::1/129',
    '1.2.3.4/x',
    ',',
  ])('refuses %j', (value) => {
    expect(() => parseTrustProxy(value)).toThrow('TRUST_PROXY');
  });
});
