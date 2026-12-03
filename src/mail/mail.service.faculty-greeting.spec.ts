import { ConfigService } from '@nestjs/config';
import type { SendMailOptions } from 'nodemailer';
import type { DataSource } from 'typeorm';
import { MailService } from './mail.service';

// No SMTP connection from this test (the constructor verifies the transporter).
jest.mock('nodemailer', () => ({
  createTransport: () => ({ verify: jest.fn(), sendMail: jest.fn() }),
}));

type Internals = {
  sendMailReliable: (mailOptions: SendMailOptions) => Promise<unknown>;
};

/** Fictional accounts: email -> name on the CIEL PK account. */
const ACCOUNTS: Record<string, string> = {
  'sana@uni.example': 'Dr. Sana Malik',
  'noname@uni.example': 'noname@uni.example',
};

function makeService(opts: { db?: 'ok' | 'down' | 'none' } = {}) {
  const config = {
    get: jest.fn((key: string) =>
      key === 'FRONTEND_URL' ? 'https://cielpk.com' : undefined,
    ),
  } as unknown as ConfigService;
  const query = jest.fn((_sql: string, params: string[]) =>
    opts.db === 'down'
      ? Promise.reject(new Error('connection lost'))
      : Promise.resolve(
          ACCOUNTS[params[0]] ? [{ name: ACCOUNTS[params[0]] }] : [],
        ),
  );
  const dataSource =
    opts.db === 'none'
      ? undefined
      : ({ isInitialized: true, query } as unknown as DataSource);
  const service = new MailService(config, dataSource);
  const sent: SendMailOptions[] = [];
  (service as unknown as Internals).sendMailReliable = (m) => {
    sent.push(m);
    return Promise.resolve({ messageId: 'ok' });
  };
  const html = () => {
    const h = sent[sent.length - 1]?.html;
    return typeof h === 'string' ? h : '';
  };
  return { service, html, query };
}

describe('Faculty emails greet the faculty member by name', () => {
  it('approval request: uses the name on the faculty account (any letter case in the email)', async () => {
    const { service, html, query } = makeService();
    await service.sendFacultyApprovalRequest(
      'Sana@Uni.Example',
      'Ayesha Khan',
      'Literacy circle',
      'app-1',
    );
    expect(html()).toContain('Dear Dr. Sana Malik,');
    expect(html()).not.toContain('Faculty Colleague');
    expect(query.mock.calls[0][1]).toEqual(['sana@uni.example']);
  });

  it('collaborator notice and invite: account name, and a passed name wins over the account', async () => {
    const { service, html } = makeService();
    await service.sendFacultyCollaboratorNotice(
      'sana@uni.example',
      'Ayesha Khan',
      'Literacy circle',
    );
    expect(html()).toContain('Dear Dr. Sana Malik,');
    await service.sendFacultyInvite(
      'new@uni.example',
      'Ayesha Khan',
      'Literacy circle',
      'Prof. Imran <Ali>',
    );
    expect(html()).toContain('Dear Prof. Imran &lt;Ali&gt;,');
  });

  it('keeps the generic greeting when there is no account, the name is only the email, or the lookup fails', async () => {
    const a = makeService();
    await a.service.sendFacultyInvite('new@uni.example', 'A', 'B');
    expect(a.html()).toContain('Dear Faculty Colleague,');
    await a.service.sendFacultyApprovalRequest(
      'noname@uni.example',
      'A',
      'B',
      'x',
    );
    expect(a.html()).toContain('Dear Faculty Colleague,');

    const down = makeService({ db: 'down' });
    await down.service.sendFacultyApprovalRequest(
      'sana@uni.example',
      'A',
      'B',
      'x',
    );
    expect(down.html()).toContain('Dear Faculty Colleague,');

    const none = makeService({ db: 'none' });
    await none.service.sendFacultyCollaboratorNotice(
      'sana@uni.example',
      'A',
      'B',
    );
    expect(none.html()).toContain('Dear Faculty Colleague,');
  });

  it('QCI endorse email: falls back to the account name when the event has no faculty name', async () => {
    const { service, html } = makeService();
    await service.sendQciOpenEventEndorsementRequest({
      to: 'sana@uni.example',
      facultyName: '',
      leadName: 'Ayesha Khan',
      eventId: 'ev-1',
      title: 'Tree plantation drive',
      eventDate: '2027-01-09',
      startTime: '09:00',
      endTime: '14:00',
      location: 'Main lawn',
      capacity: 50,
      token: 'a'.repeat(48),
    });
    expect(html()).toContain('Dear Dr. Sana Malik,');
  });

  it('student opportunity verification: account name when the supervisor name was left empty', async () => {
    const { service, html } = makeService();
    await service.sendFacultyStudentOpportunityVerification(
      'sana@uni.example',
      'Literacy circle',
      'tok',
      { studentName: 'Ayesha Khan' },
    );
    expect(html()).toContain('Dear Dr. Sana Malik,');
  });

  it('a typed supervisor name is used without a database lookup', async () => {
    const { service, html, query } = makeService();
    await service.sendReportSupervisionRequest({
      to: 'sana@uni.example',
      facultyName: 'Dr. S. Malik',
      studentName: 'Ayesha Khan',
      title: 'Literacy circle',
      teamSize: 1,
    });
    expect(html()).toContain('Dear Dr. S. Malik,');
    expect(query).not.toHaveBeenCalled();
  });
});
