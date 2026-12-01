import {
  CII_BANK_QUESTION_IDS,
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

  it('saves a 40-question bank package answer with its sources, and keeps it on later actions', () => {
    expect(CII_BANK_QUESTION_IDS).toHaveLength(40);
    expect(new Set(CII_BANK_QUESTION_IDS).size).toBe(40);
    const one = applyCiiReviewAction(
      emptyCiiReviewRecord(),
      {
        action: 'answer',
        questionId: 'M04-Q01',
        answerStatus: 'Fully supported',
        answerReason: ' Two students on the verified roster. ',
        answerRefs: ['OPP', 'ATTEND', 'E01', 'OPP'],
      },
      'admin-1',
      AT,
    )!;
    expect(one.revision).toBe(1);
    expect(one.answers['M04-Q01']).toEqual({
      status: 'Fully supported',
      reason: 'Two students on the verified roster.',
      refs: ['OPP', 'ATTEND', 'E01'],
      by: 'admin-1',
      at: AT,
    });
    expect(one.events[0]).toMatchObject({
      event: 'Package answer saved',
      detail: 'M04-Q01 · Fully supported',
    });
    // Same answer again: nothing changes.
    expect(
      applyCiiReviewAction(
        one,
        {
          action: 'answer',
          questionId: 'M04-Q01',
          answerStatus: 'Fully supported',
          answerReason: 'Two students on the verified roster.',
          answerRefs: ['OPP', 'ATTEND', 'E01'],
        },
        'admin-1',
        AT,
      ),
    ).toBeNull();
    // Inspections and concerns keep the saved answers.
    const two = applyCiiReviewAction(
      one,
      { action: 'inspect', fileKey: 'x.jpg' },
      'a',
      AT,
    )!;
    const three = applyCiiReviewAction(
      two,
      {
        action: 'concern',
        concernStatus: 'open',
        concernNote: 'Dates differ.',
      },
      'a',
      AT,
    )!;
    expect(three.answers).toEqual(one.answers);
    // Round-trips through storage.
    expect(readCiiReviewRecord(JSON.parse(JSON.stringify(three)))).toEqual(
      three,
    );
  });

  it('refuses an unknown question, a missing status or reason, an unsourced supported answer and an unknown source', () => {
    const base = emptyCiiReviewRecord();
    const run = (over: Record<string, unknown>) => () =>
      applyCiiReviewAction(
        base,
        {
          action: 'answer',
          questionId: 'M04-Q01',
          answerStatus: 'Unsupported',
          answerReason: 'No register was uploaded.',
          answerRefs: [],
          ...over,
        } as never,
        'a',
        AT,
      );
    expect(run({})).not.toThrow();
    expect(run({ questionId: 'M99-Q99' })).toThrow(CiiReviewRecordError);
    expect(run({ answerStatus: 'Maybe' })).toThrow(CiiReviewRecordError);
    expect(run({ answerReason: '   ' })).toThrow(CiiReviewRecordError);
    expect(run({ answerStatus: 'Partially supported' })).toThrow(
      'Cite a source for the supported answer.',
    );
    expect(
      run({ answerStatus: 'Partially supported', answerRefs: ['S4', 'ADD-2'] }),
    ).not.toThrow();
    expect(run({ answerRefs: ['https://x'] })).toThrow(CiiReviewRecordError);
  });

  it('drops malformed stored answers when reading', () => {
    const read = readCiiReviewRecord({
      revision: 3,
      answers: {
        'M04-Q01': {
          status: 'Not applicable',
          reason: 'r',
          refs: ['S1', 'bad ref'],
        },
        'M99-Q99': { status: 'Unsupported', reason: 'r', refs: [] },
        'M03-Q01': { status: 'Maybe', reason: 'r' },
      },
    });
    expect(Object.keys(read.answers)).toEqual(['M04-Q01']);
    expect(read.answers['M04-Q01'].refs).toEqual(['S1']);
  });
});
