import {
  CII_REVIEW_EVENT_LIMIT,
  CiiReviewRecordError,
  applyCiiReviewAction,
  ciiReviewFileKey,
  emptyCiiReviewRecord,
  readCiiReviewRecord,
} from './cii-review-record';

const AT = '2026-12-01T10:00:00.000Z';

describe('CII review record', () => {
  it('reads a missing or malformed value as an empty record', () => {
    expect(readCiiReviewRecord(null)).toEqual(emptyCiiReviewRecord());
    expect(readCiiReviewRecord('x')).toEqual(emptyCiiReviewRecord());
    expect(
      readCiiReviewRecord({
        revision: -2,
        inspected: [],
        concern: { status: 'bad' },
      }),
    ).toEqual(emptyCiiReviewRecord());
  });

  it('keys an original by its URL without the signed query string', () => {
    expect(
      ciiReviewFileKey(' https://cdn.example.com/a/photo.jpg?sig=1#x '),
    ).toBe('https://cdn.example.com/a/photo.jpg');
  });

  it('marks an original inspected once, then withdraws it, logging both', () => {
    const one = applyCiiReviewAction(
      emptyCiiReviewRecord(),
      {
        action: 'inspect',
        fileKey: 'https://cdn.example.com/a.jpg?sig=1',
        fileName: 'a.jpg',
      },
      'admin-1',
      AT,
    )!;
    expect(one.revision).toBe(1);
    expect(one.inspected['https://cdn.example.com/a.jpg']).toEqual({
      name: 'a.jpg',
      by: 'admin-1',
      at: AT,
    });
    expect(one.events).toEqual([
      { event: 'Original inspected', detail: 'a.jpg', by: 'admin-1', at: AT },
    ]);
    // Same file again: nothing to save.
    expect(
      applyCiiReviewAction(
        one,
        { action: 'inspect', fileKey: 'https://cdn.example.com/a.jpg?sig=2' },
        'admin-1',
        AT,
      ),
    ).toBeNull();
    const two = applyCiiReviewAction(
      one,
      { action: 'uninspect', fileKey: 'https://cdn.example.com/a.jpg' },
      'admin-2',
      AT,
    )!;
    expect(two.inspected).toEqual({});
    expect(two.events.map((e) => e.event)).toEqual([
      'Original inspected',
      'Inspection withdrawn',
    ]);
    expect(() =>
      applyCiiReviewAction(
        two,
        { action: 'inspect', fileKey: '  ' },
        'admin-1',
        AT,
      ),
    ).toThrow(CiiReviewRecordError);
  });

  it('records, resolves and clears a material concern with a note', () => {
    expect(() =>
      applyCiiReviewAction(
        emptyCiiReviewRecord(),
        { action: 'concern', concernStatus: 'open', concernNote: 'short' },
        'a',
        AT,
      ),
    ).toThrow('at least 8 characters');
    const open = applyCiiReviewAction(
      emptyCiiReviewRecord(),
      {
        action: 'concern',
        concernStatus: 'open',
        concernNote: 'Consent form for E03 is missing',
      },
      'a',
      AT,
    )!;
    expect(open.concern?.status).toBe('open');
    const resolved = applyCiiReviewAction(
      open,
      {
        action: 'concern',
        concernStatus: 'resolved',
        concernNote: 'Signed consent received from the host',
      },
      'a',
      AT,
    )!;
    expect(resolved.concern?.status).toBe('resolved');
    expect(resolved.events.map((e) => e.event)).toEqual([
      'Material concern recorded',
      'Material concern resolved',
    ]);
    const none = applyCiiReviewAction(
      resolved,
      { action: 'concern', concernStatus: 'none' },
      'a',
      AT,
    )!;
    expect(none.concern).toEqual({ status: 'none', note: '', by: 'a', at: AT });
    expect(
      applyCiiReviewAction(
        none,
        { action: 'concern', concernStatus: 'none' },
        'a',
        AT,
      ),
    ).toBeNull();
  });

  it('keeps only the latest events', () => {
    let record = emptyCiiReviewRecord();
    for (let i = 0; i < CII_REVIEW_EVENT_LIMIT + 5; i += 1) {
      record = applyCiiReviewAction(
        record,
        { action: 'inspect', fileKey: `f${i}` },
        'a',
        AT,
      )!;
    }
    expect(record.events).toHaveLength(CII_REVIEW_EVENT_LIMIT);
    expect(record.events[0].detail).toBe('f5');
  });
});
