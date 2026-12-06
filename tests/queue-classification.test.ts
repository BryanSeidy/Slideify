import {
  isDefinitiveQueueRejection,
  QueueAddTimeoutError,
} from '../apps/api/src/generation/generation.service';

/**
 * M007.1 — queue.add outcome classification.
 *
 * A generation may only be marked FAILED/503 when the error PROVES Redis never
 * accepted the job. Evidence matters: a raw connection error alone is ambiguous
 * because the command may have been accepted before the close was observed.
 */
describe('M007.1 — queue add outcome classification', () => {
  it('our own timeout is uncertain (job may still be in flight)', () => {
    expect(isDefinitiveQueueRejection(new QueueAddTimeoutError())).toBe(false);
    expect(
      isDefinitiveQueueRejection(new QueueAddTimeoutError(), {
        clientReadyBeforeAdd: false,
      }),
    ).toBe(false);
  });

  it('connection error before client was ever ready is a definitive rejection', () => {
    for (const code of [
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
      'EHOSTUNREACH',
      'ENETUNREACH',
    ]) {
      expect(
        isDefinitiveQueueRejection(
          { code, message: 'connect failed' },
          { clientReadyBeforeAdd: false },
        ),
      ).toBe(true);
    }
    expect(
      isDefinitiveQueueRejection(new Error('Connection is closed.'), {
        clientReadyBeforeAdd: false,
      }),
    ).toBe(true);
  });

  it('same connection errors after a ready connection are uncertain (command may have been accepted)', () => {
    for (const code of ['ECONNREFUSED', 'ENOTFOUND']) {
      expect(
        isDefinitiveQueueRejection(
          { code, message: 'connect failed after ready' },
          { clientReadyBeforeAdd: true },
        ),
      ).toBe(false);
    }
    expect(
      isDefinitiveQueueRejection(new Error('Connection is closed.'), {
        clientReadyBeforeAdd: true,
      }),
    ).toBe(false);
  });

  it('raw connection error without readiness evidence is uncertain (conservative default)', () => {
    expect(isDefinitiveQueueRejection({ code: 'ECONNREFUSED', message: 'x' })).toBe(false);
    expect(isDefinitiveQueueRejection(new Error('Connection is closed.'))).toBe(false);
  });

  it('max-retries-after-send is uncertain (command may have been applied)', () => {
    const error = Object.assign(new Error('Reached the max retries per request'), {
      name: 'MaxRetriesPerRequestError',
    });
    expect(isDefinitiveQueueRejection(error, { clientReadyBeforeAdd: false })).toBe(false);
  });

  it('any other error is treated as uncertain', () => {
    expect(isDefinitiveQueueRejection(new Error('socket hang up'))).toBe(false);
    // ECONNRESET can happen after the command reached Redis: uncertain.
    expect(isDefinitiveQueueRejection(new Error('read ECONNRESET'))).toBe(false);
    expect(isDefinitiveQueueRejection(null)).toBe(false);
    expect(isDefinitiveQueueRejection(undefined)).toBe(false);
  });
});
