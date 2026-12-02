import { ConfigService } from '@nestjs/config';
import type { SendMailOptions } from 'nodemailer';
import { MailService } from './mail.service';

// No SMTP connection from this test (the constructor verifies the transporter).
jest.mock('nodemailer', () => ({
  createTransport: () => ({ verify: jest.fn(), sendMail: jest.fn() }),
}));

type Internals = {
  sendMailReliable: (mailOptions: SendMailOptions) => Promise<unknown>;
};

function makeService() {
  const config = {
    get: jest.fn((key: string) =>
      key === 'FRONTEND_URL' ? 'https://cielpk.com' : undefined,
    ),
  } as unknown as ConfigService;
  const service = new MailService(config);
  const sent: SendMailOptions[] = [];
  (service as unknown as Internals).sendMailReliable = (m) => {
    sent.push(m);
    return Promise.resolve({ messageId: 'ok' });
  };
  return { service, sent };
}

const input = {
  to: 'sana@uni.example',
  facultyName: 'Dr. Sana Malik',
  leadName: 'Ayesha <Khan>',
  eventId: 'ev-1',
  title: 'Tree plantation drive',
  eventDate: '2026-12-09',
  startTime: '09:00',
  endTime: '14:00',
  location: 'Main lawn',
  capacity: 100,
};

describe('sendQciOpenEventEndorsementRequest: faculty decides without signing in', () => {
  it('with a token: Review and endorse, Ask for changes and Reject all open the no-sign-in page', async () => {
    const { service, sent } = makeService();
    const token = 'ab'.repeat(24);
    await service.sendQciOpenEventEndorsementRequest({ ...input, token });
    const html = typeof sent[0].html === 'string' ? sent[0].html : '';
    expect(html).toContain(`href="https://cielpk.com/qci/endorse/${token}"`);
    expect(html).toContain(
      `href="https://cielpk.com/qci/endorse/${token}?do=revise"`,
    );
    expect(html).toContain(
      `href="https://cielpk.com/qci/endorse/${token}?do=reject"`,
    );
    expect(html).toContain('>Ask for changes</a>');
    expect(html).toContain('>Reject</a>');
    expect(html).toContain('No sign-in needed');
    expect(html).not.toContain('Sign in with this email address');
    expect(html).toContain('Ayesha &lt;Khan&gt;');
  });

  it('without a token it still links to the faculty dashboard (sign-in), as before', async () => {
    const { service, sent } = makeService();
    await service.sendQciOpenEventEndorsementRequest(input);
    const html = typeof sent[0].html === 'string' ? sent[0].html : '';
    expect(html).toContain(
      'https://cielpk.com/dashboard/faculty/quick-work?event=ev-1',
    );
    expect(html).not.toContain('/qci/endorse/');
    expect(html).toContain('Sign in with this email address');
  });
});
