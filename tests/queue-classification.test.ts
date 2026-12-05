import {
  isDefinitiveQueueRejection,
  QueueAddTimeoutError,
} from '../apps/api/src/generation/generation.service';

/**
 * M007.1 — queue.add outcome classification.
 *
 * A generation may only be marked FAILED/503 when the error PROVES Redis never
 * accepted the job. Everything else (including our own timeout, max-retries
 * after send, socket errors) must stay uncertain so the periodic reconciler can
 * recover the QUEUED row.
 */
describe('M007.1 — queue add outcome classification', () => {
  it('our own timeout is uncertain (job may still be in flight)', () => {
    expect(isDefinitiveQueueRejection(new QueueAddTimeoutError())).toBe(false);
  });

  it('connection refused/DNS failures are definitive rejections', () => {
    for (const code of [
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
      'EHOSTUNREACH',
      'ENETUNREACH',
    ]) {
      expect(isDefinitiveQueueRejection({ code, message: 'x' })).toBe(true);
    }
  });

  it('a never-ready connection ("Connection is closed.") is definitive', () => {
    expect(
      isDefinitiveQueueRejection(new Error('Connection is closed.')),
    ).toBe(true);
  });

  it('max-retries-after-send is uncertain (command may have been applied)', () => {
    const error = Object.assign(new Error('Reached the max retries per request'), {
      name: 'MaxRetriesPerRequestError',
    });
    expect(isDefinitiveQueueRejection(error)).toBe(false);
  });

  it('any other error is treated as uncertain', () => {
    expect(isDefinitiveQueueRejection(new Error('socket hang up'))).toBe(false);
    // ECONNRESET can happen after the command reached Redis: uncertain.
    expect(isDefinitiveQueueRejection(new Error('read ECONNRESET'))).toBe(false);
    expect(isDefinitiveQueueRejection(null)).toBe(false);
    expect(isDefinitiveQueueRejection(undefined)).toBe(false);
  });
});
