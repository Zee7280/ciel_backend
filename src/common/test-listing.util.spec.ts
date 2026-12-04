import { isTestListingTitle } from './test-listing.util';

describe('isTestListingTitle', () => {
  it('recognises the CIEL PK test listings', () => {
    for (const t of [
      'CIEL PK TEST 2: DO NOT APPLY: SOS Class Transformation',
      'Test1. Dont Apply (SOS CLASS UPGRADE)',
      'TEST – Campus Clean-Up and Recycling Drive',
      'test: smoke run',
      'Reading circle (do not apply)',
    ])
      expect(isTestListingTitle(t)).toBe(true);
  });
  it('keeps real projects that only mention a test', () => {
    for (const t of [
      'Blood Test Awareness Camp',
      'Free Hepatitis Testing Drive',
      'SOS Classroom Learning Environment Transformation Program',
      'Testimonials of Lahore elders',
      '',
      null,
    ])
      expect(isTestListingTitle(t)).toBe(false);
  });
});
