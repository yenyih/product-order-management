import { isIP } from 'node:net';

/**
 * What logins are counted by: an IPv4 address, however the connection writes it, or the /64 of an
 * IPv6 address, as one customer has all of that. Anything else stays as it is.
 */
export function clientAddress(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  // URL writes every IPv6 address in one way, in hexadecimal. It takes no zone, as in "%eth0".
  const { hostname } = new URL(`http://[${ip.split('%', 1)[0]}]`);
  const [head = [], tail = []] = hostname
    .slice(1, -1)
    .split('::')
    .map((part) => part.split(':').filter((group) => group !== ''));
  const zeros = Array<string>(8 - head.length - tail.length).fill('0');
  const groups = [...head, ...zeros, ...tail];
  if (groups.slice(0, 6).join(':') === '0:0:0:0:0:ffff') {
    const bytes = groups.slice(6).flatMap((group) => {
      const value = parseInt(group, 16);
      return [value >> 8, value & 255];
    });
    return bytes.join('.');
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}
