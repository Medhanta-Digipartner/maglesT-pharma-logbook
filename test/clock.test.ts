import { afterEach, describe, expect, it } from 'vitest';
import { serverNow, serverNowMs, setServerTime } from '../web/src/clock.js';
import { daysLeft } from '../web/src/api.js';

// Plant step 2: the screens' "now" follows the server's clock (a simulated plant's may be days away from the browser's).
describe('server clock on the screens', () => {
  afterEach(() => setServerTime(new Date().toISOString()));

  it('follows the server time and ignores a missing or bad one', () => {
    const ahead = Date.now() + 10 * 86_400_000;
    setServerTime(new Date(ahead).toISOString());
    expect(Math.abs(serverNowMs() - ahead)).toBeLessThan(1000);
    setServerTime(undefined);
    setServerTime('not a date');
    expect(Math.abs(serverNow().getTime() - ahead)).toBeLessThan(1000);
  });

  it('counts days left from the server day', () => {
    setServerTime('2027-03-10T06:00:00Z');
    expect(daysLeft('2027-03-10')).toBe('today');
    expect(daysLeft('2027-03-12')).toBe('in 2\u00a0days');
    expect(daysLeft('2027-03-09')).toBe('1\u00a0day overdue');
  });
});
