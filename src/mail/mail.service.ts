import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type { Address } from 'nodemailer/lib/mailer';
import type { SentMessageInfo } from 'nodemailer/lib/smtp-transport';
import sanitizeHtmlModule from 'sanitize-html';
import { DataSource } from 'typeorm';

/** Minimal local typing for the subset of sanitize-html used here (the package ships no types). */
type SanitizeHtmlOptions = {
  allowedTags?: string[];
  allowedAttributes?: Record<string, string[]>;
  allowedSchemes?: string[];
  transformTags?: Record<
    string,
    (
      tagName: string,
      attribs: Record<string, string>,
    ) => { tagName: string; attribs: Record<string, string> }
  >;
};
const sanitizeHtml = sanitizeHtmlModule as (
  dirty: string,
  options?: SanitizeHtmlOptions,
) => string;

/** Optional structured summary for faculty/partner verification emails. */
/** Why a reviewer receives a verification email again: a revised resubmission (fresh link) or a reminder. */
export type ReviewerEmailContext = {
  kind: 'resubmission' | 'reminder';
  /** Opportunity version being reviewed (v2, v3 …) for a resubmission. */
  version?: number | null;
  /** The reviewer's own revision feedback that the creator acted on. */
  previousFeedback?: string | null;
  /** ISO time of that revision request. */
  feedbackAt?: string | null;
};

export interface OpportunityVerificationEmailDetails {
  /** Shown as "Reference ID" in the review-email summary table. */
  opportunityId?: string;
  /** Display-only CS-YEAR-XXXX — same master record, not a sequential counter. */
  publicCode?: string;
  studentName?: string;
  studentUniversity?: string;
  /** Student / creator university line for faculty summary emails. */
  institutionName?: string;
  /** Supervision.supervisor_name — greeting "Dear …" for faculty reviewer. */
  facultyReviewerName?: string;
  /** Supervision.faculty_department — dedicated bullet in faculty approval email. */
  departmentName?: string;
  facultyAuthorName?: string;
  facultyAuthorEmail?: string;
  mode?: string;
  typesLine?: string;
  timelineSummary?: string;
  locationSummary?: string;
  sdgLabel?: string;
  partnerOrganization?: string;
  /** Greeting for partner verification (contact person or organization name). */
  partnerRecipientName?: string;
  executionSummary?: string;
  facultySupervisionLine?: string;
  objectivesPreview?: string;
  /** Display string for volunteers required (e.g. "12" or "Not specified"). */
  volunteersRequired?: string;
}

export const ADMIN_BULK_EMAIL_MAX_RECIPIENTS = 200;
const ADMIN_EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

export type AdminBulkEmailResult = {
  sent: string[];
  failed: string[];
  skipped: string[];
};

@Injectable()
export class MailService {
  private transporter: nodemailer.Transporter<SentMessageInfo>;
  /** Alternate GoDaddy port (465↔587) used once if primary retries are exhausted. */
  private fallbackTransporter: nodemailer.Transporter<SentMessageInfo> | null =
    null;
  private readonly logger = new Logger(MailService.name);

  constructor(
    private configService: ConfigService,
    /** Only used to look up a faculty member's name for the greeting; absent in unit tests. */
    @Optional() private readonly dataSource?: DataSource,
  ) {
    const user =
      this.configService.get<string>('MAIL_USER') || process.env.MAIL_USER;
    const pass =
      this.configService.get<string>('MAIL_PASS') || process.env.MAIL_PASS;
    const host =
      this.configService.get<string>('MAIL_HOST') ||
      process.env.MAIL_HOST ||
      'smtpout.secureserver.net';
    const port = Number(
      this.configService.get<string>('MAIL_PORT') ||
        process.env.MAIL_PORT ||
        587,
    );
    const secureEnv = (
      this.configService.get<string>('MAIL_SECURE') ||
      process.env.MAIL_SECURE ||
      ''
    ).toLowerCase();
    const secure = secureEnv === 'true' || secureEnv === '1' || port === 465;

    this.logger.log(
      `MailService init. USER found: ${!!user}, PASS found: ${!!pass}, HOST: ${host}, PORT: ${port}, SECURE: ${secure}`,
    );

    if (!user || !pass) {
      this.logger.error(
        'CRITICAL: MAIL_USER or MAIL_PASS is missing — outbound mail will fail until configured.',
      );
    }

    this.transporter = this.buildTransporter({
      host,
      port,
      secure,
      user,
      pass,
    });

    // GoDaddy / Secureserver: if primary is 587 STARTTLS, keep 465 SSL as fallback (and vice versa).
    const fallbackPort = port === 465 ? 587 : 465;
    const fallbackSecure = fallbackPort === 465;
    if (fallbackPort !== port) {
      this.fallbackTransporter = this.buildTransporter({
        host,
        port: fallbackPort,
        secure: fallbackSecure,
        user,
        pass,
      });
      this.logger.log(
        `MailService fallback SMTP ready on ${host}:${fallbackPort} (secure=${fallbackSecure})`,
      );
    }

    this.transporter.verify((error) => {
      if (error) {
        this.logger.error(
          `Primary transporter verification failed (${host}:${port}): ${error.message}`,
        );
      } else {
        this.logger.log(
          `Primary transporter ready (${host}:${port}, secure=${secure})`,
        );
      }
    });
  }

  private buildTransporter(opts: {
    host: string;
    port: number;
    secure: boolean;
    user?: string;
    pass?: string;
  }): nodemailer.Transporter<SentMessageInfo> {
    const rejectUnauthorized =
      (
        this.configService.get<string>('MAIL_TLS_REJECT_UNAUTHORIZED') ||
        process.env.MAIL_TLS_REJECT_UNAUTHORIZED ||
        'true'
      ).toLowerCase() !== 'false';

    return nodemailer.createTransport({
      host: opts.host,
      port: opts.port,
      secure: opts.secure,
      // Port 587 needs explicit STARTTLS; without it some hosts hang or drop auth.
      requireTLS: !opts.secure && opts.port === 587,
      auth:
        opts.user && opts.pass
          ? { user: opts.user, pass: opts.pass }
          : undefined,
      connectionTimeout: 20_000,
      greetingTimeout: 20_000,
      socketTimeout: 45_000,
      tls: {
        minVersion: 'TLSv1.2',
        rejectUnauthorized,
      },
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private isTransientSmtpError(err: unknown): boolean {
    const e = err as {
      code?: string;
      responseCode?: number;
      message?: string;
    };
    const code = String(e?.code || '').toUpperCase();
    const msg = String(e?.message || '').toLowerCase();
    const responseCode = Number(e?.responseCode || 0);
    if (
      [
        'ETIMEDOUT',
        'ESOCKET',
        'ECONNECTION',
        'ECONNRESET',
        'ECONNREFUSED',
        'ENOTFOUND',
        'EAI_AGAIN',
        'ETLS',
        'EENVELOPE',
      ].includes(code)
    ) {
      return true;
    }
    // 4xx SMTP = transient; 421/451 common on rate limits / greylisting.
    if (responseCode >= 400 && responseCode < 500) return true;
    if (
      msg.includes('timeout') ||
      msg.includes('temporarily') ||
      msg.includes('try again') ||
      msg.includes('greylist') ||
      msg.includes('connection')
    ) {
      return true;
    }
    return false;
  }

  /**
   * Central send path: retries transient SMTP failures, then tries the alternate
   * GoDaddy port once so faculty/partner verification mail is not lost to a flaky socket.
   */
  private async sendMailReliable(
    mailOptions: nodemailer.SendMailOptions,
  ): Promise<SentMessageInfo> {
    // Every caller passes plain address strings; structured Address objects fall back to .address.
    const recipientText = (r: string | Address | undefined): string =>
      typeof r === 'string' ? r : r?.address || '';
    const to = Array.isArray(mailOptions.to)
      ? mailOptions.to.map(recipientText).join(', ')
      : recipientText(mailOptions.to);
    if (!to.trim()) {
      throw new Error('Mail send aborted: empty recipient');
    }

    const maxAttempts = 3;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const info = await this.transporter.sendMail(mailOptions);
        this.logger.log(
          `Mail sent to ${to} (attempt ${attempt}/${maxAttempts}) id=${info.messageId || 'n/a'}`,
        );
        return info;
      } catch (err) {
        lastError = err as Error;
        const transient = this.isTransientSmtpError(err);
        this.logger.warn(
          `Mail send failed to ${to} (attempt ${attempt}/${maxAttempts}, transient=${transient}): ${lastError.message}`,
        );
        if (!transient || attempt === maxAttempts) break;
        await this.sleep(500 * attempt);
      }
    }

    if (this.fallbackTransporter) {
      try {
        const info = await this.fallbackTransporter.sendMail(mailOptions);
        this.logger.log(
          `Mail sent via fallback SMTP to ${to} id=${info.messageId || 'n/a'}`,
        );
        return info;
      } catch (err) {
        lastError = err as Error;
        this.logger.error(
          `Fallback SMTP also failed to ${to}: ${lastError.message}`,
        );
      }
    }

    throw lastError || new Error(`Mail send failed to ${to}`);
  }

  private wrapOfficialTemplate(opts: {
    heading: string;
    bodyHtml: string;
  }): string {
    return `
      <div style="background: #f8fafc; padding: 32px 16px; font-family: Arial, sans-serif;">
        <div style="max-width: 680px; margin: 0 auto; background: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">
          
          <!-- Header Section -->
       
            <div style="display: flex; align-items: center; gap: 16px;">
                <div style="color: #ffffff; font-weight: 600; font-size: 14px; margin-bottom: 4px;">COMMUNITY IMPACT EDUCATION LAB</div>
            </div>
    

          <!-- Content Section -->
          <div style="padding: 28px;">
            <div style="color: #374151; font-size: 15px; line-height: 1.6;">
              ${opts.bodyHtml}
            </div>

            <!-- Separator -->
            <div style="margin: 28px 0; height: 1px; background: #e5e7eb;"></div>

            <!-- Support & Contact Section -->
            <div style="background: #f9fafb; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
              <table role="presentation" width="100%" style="border-collapse: collapse;">
                <tr>
                  <td style="vertical-align: top; padding-right: 16px;">
                    <p style="margin: 0 0 12px 0; color: #374151; font-size: 14px; font-weight: 600;">Need Help?</p>
                    <div style="color: #6b7280; font-size: 13px; line-height: 1.5;">
                      Email: <a href="mailto:support@cielpk.com" style="color: #3b82f6; text-decoration: none;">support@cielpk.com</a><br />
                      Website: <a href="${this.buildFrontendLink('/', {})}" style="color: #3b82f6; text-decoration: none;">cielpk.com</a><br />
                      WhatsApp (24/7): <a href="https://wa.me/923712243575" style="color: #059669; text-decoration: none;">0371-2243575</a>
                    </div>
                  </td>
                  <td style="vertical-align: top; text-align: right;">
                    <p style="margin: 0; color: #6b7280; font-size: 12px; line-height: 1.4;">
                      Official communication from<br />
                      <strong style="color: #374151;">Community Impact Education Lab (CIEL PK)</strong>
                    </p>
                  </td>
                </tr>
              </table>
            </div>

            <!-- Footer -->
            <div style="text-align: center; padding: 16px 0;">
              <p style="margin: 0; color: #374151; font-size: 14px; line-height: 1.5;">
                Regards,<br />
                <strong>CIEL PK Team</strong>
              </p>
            </div>
          </div>
        </div>
        
        <!-- Footer Note -->
        <div style="text-align: center; margin-top: 20px; color: #9ca3af; font-size: 12px;">
          This email was sent by CIEL PK. Please do not reply to this email.
        </div>
      </div>
    `;
  }

  async sendAdminComposedEmail(
    to: string,
    subject: string,
    message: string,
  ): Promise<AdminBulkEmailResult>;
  async sendAdminComposedEmail(opts: {
    to: string[];
    subject: string;
    messageHtml: string;
    messageText?: string;
    image?: Express.Multer.File;
  }): Promise<AdminBulkEmailResult>;
  async sendAdminComposedEmail(
    arg1:
      | string
      | {
          to: string[];
          subject: string;
          messageHtml: string;
          messageText?: string;
          image?: Express.Multer.File;
        },
    arg2?: string,
    arg3?: string,
  ): Promise<AdminBulkEmailResult> {
    const opts =
      typeof arg1 === 'string'
        ? {
            to: [arg1],
            subject: String(arg2 ?? ''),
            messageHtml: `<p>${this.escHtmlPlain(String(arg3 ?? '')).replace(/\r?\n/g, '<br />')}</p>`,
          }
        : arg1;

    const from =
      this.configService.get<string>('MAIL_ADMIN_FROM') ||
      'CIEL Admin <admin@cielpk.com>';
    const subjectTrim = (opts.subject || '').trim();

    const sanitizedBody = this.sanitizeAdminHtml(opts.messageHtml || '');
    const bodyWrapped = this.wrapOfficialTemplate({
      heading: subjectTrim || 'Official communication',
      bodyHtml: `<div style="margin:0;color:#0f172a;font-size:14px;line-height:1.7;">${sanitizedBody}</div>`,
    });

    const text = (
      opts.messageText ||
      this.htmlToText(sanitizedBody) ||
      ''
    ).trim();
    const rawList = (opts.to || [])
      .map((x) => String(x).trim())
      .filter(Boolean);
    // Validate + dedupe (case-insensitive) server-side; invalid addresses are reported as skipped.
    const seen = new Set<string>();
    const toList: string[] = [];
    const skipped: string[] = [];
    for (const addr of rawList) {
      const key = addr.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (!ADMIN_EMAIL_RE.test(addr) || addr.length > 254) {
        skipped.push(addr);
        continue;
      }
      toList.push(addr);
    }
    if (toList.length > ADMIN_BULK_EMAIL_MAX_RECIPIENTS) {
      throw new BadRequestException(
        `Too many recipients (${toList.length}). The maximum is ${ADMIN_BULK_EMAIL_MAX_RECIPIENTS} per send.`,
      );
    }
    if (!toList.length) {
      throw new BadRequestException('No valid recipient email addresses.');
    }

    const attachments: any[] = [];
    if (opts.image?.buffer?.length) {
      attachments.push({
        filename: opts.image.originalname || 'image',
        content: opts.image.buffer,
        contentType: opts.image.mimetype || 'application/octet-stream',
      });
    }

    // One message per recipient so addresses are never exposed to each other and one bad
    // address cannot fail the whole send.
    const sent: string[] = [];
    const failed: string[] = [];
    let lastError: Error | undefined;
    for (const recipient of toList) {
      try {
        await this.sendMailReliable({
          from,
          to: recipient,
          subject: subjectTrim || 'CIEL PK message',
          replyTo: from,
          text,
          html: bodyWrapped,
          attachments: attachments.length ? attachments : undefined,
        });
        sent.push(recipient);
      } catch (error) {
        lastError = error as Error;
        failed.push(recipient);
        this.logger.error(
          `Admin composed email failed for ${recipient}`,
          (error as Error)?.stack,
        );
      }
    }
    this.logger.log(
      `Admin composed email: ${sent.length} sent, ${failed.length} failed, ${skipped.length} skipped`,
    );
    if (typeof arg1 === 'string' && !sent.length && lastError) {
      throw lastError;
    }
    return { sent, failed, skipped };
  }

  private sanitizeAdminHtml(html: string): string {
    return sanitizeHtml(html, {
      allowedTags: [
        'p',
        'br',
        'strong',
        'b',
        'em',
        'i',
        'u',
        'ul',
        'ol',
        'li',
        'a',
        'span',
        'div',
        'h1',
        'h2',
        'h3',
        'blockquote',
      ],
      allowedAttributes: {
        a: ['href', 'target', 'rel'],
        span: ['style'],
        div: ['style'],
        p: ['style'],
      },
      allowedSchemes: ['http', 'https', 'mailto'],
      transformTags: {
        a: (tagName, attribs) => {
          const href = attribs.href || '';
          const safeRel = 'noopener noreferrer';
          return {
            tagName,
            attribs: {
              ...attribs,
              href,
              target: '_blank',
              rel: safeRel,
            },
          };
        },
      },
    });
  }

  private htmlToText(html: string): string {
    return String(html)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<\/li>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .trim();
  }

  // (implementation lives in overload above)

  async sendWelcomeEmail(to: string, name: string) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const nameEsc = this.escHtmlPlain(name?.trim() ? name.trim() : 'there');

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Welcome to CIEL PK, ${nameEsc}</h2>
        <p>We're excited to have you join a platform built to transform community engagement into measurable, credible impact.</p>
        <p>CIEL is not just another volunteer portal. We are a verification and impact intelligence platform that ensures every hour contributed is authenticated, documented, and aligned with the Sustainable Development Goals (SDGs).</p>
        
        <h4 style="color: #4CAF50;">What makes CIEL different:</h4>
        <ul style="color: #555; line-height: 1.6;">
            <li>Verified participation with secure identity authentication</li>
            <li>Structured hour tracking and engagement validation</li>
            <li>SDG-mapped impact reporting</li>
            <li>Audit-ready documentation for institutions and partners</li>
            <li>Transparent, credible certification</li>
        </ul>

        <p>Our goal is to bridge individuals, institutions, and organizations through structured, accountable community engagement, turning service into measurable outcomes.</p>
        <p>Sign in to your account to explore verified opportunities that match your interests and your institution&rsquo;s requirements.</p>

        <div style="text-align: center; margin: 30px 0;">
          <a href="${this.buildFrontendLink('/login', {})}" style="background-color: #4CAF50; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Sign in to CIEL PK</a>
        </div>

        <p>If you need help, contact us at <a href="mailto:support@cielpk.com" style="color:#4CAF50;">support@cielpk.com</a>.</p>
        <p>Thank you for joining Community Impact Education Lab (CIEL)—where service is verified, documented, and recognised.</p>
        
        <p style="margin-top: 30px;">Warm regards,<br><strong>The CIEL PK Team</strong><br><span style="font-size:13px;color:#666;">Community Impact Education Lab</span></p>
      </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: 'Welcome to CIEL PK — your account is ready',
        html,
      });
      this.logger.log(`Welcome email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send welcome email to ${to}`,
        (error as Error).stack,
      );
      // We don't throw here to avoid failing the signup process just because of an email error
    }
  }

  /** Tells an organization's contacts about an admin decision (approved / rejected / suspended / reinstated). */
  async sendOrganizationDecisionEmail(input: {
    to: string;
    organizationName: string;
    decision: 'approved' | 'rejected' | 'suspended' | 'reinstated';
    notes?: string | null;
  }): Promise<void> {
    const to = String(input.to || '').trim();
    if (!to) return;
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const orgEsc = this.escHtmlPlain(
      input.organizationName || 'your organization',
    );
    const copy: Record<
      typeof input.decision,
      { subject: string; headline: string; body: string; color: string }
    > = {
      approved: {
        subject: 'Your organization is approved on CIEL PK',
        headline: 'Organization approved',
        body: 'Your organization has been verified. You can now sign in and publish opportunities and review reports.',
        color: '#0e7d74',
      },
      rejected: {
        subject: 'Update on your CIEL PK organization verification',
        headline: 'Verification not approved',
        body: 'We could not approve your organization at this time. You can update your details and contact support if you need help.',
        color: '#b91c1c',
      },
      suspended: {
        subject: 'Your CIEL PK organization account is suspended',
        headline: 'Account suspended',
        body: 'Access for your organization has been suspended. Please contact support to resolve this.',
        color: '#b45309',
      },
      reinstated: {
        subject: 'Your CIEL PK organization account is active again',
        headline: 'Account reinstated',
        body: 'Access for your organization has been restored. You can sign in as usual.',
        color: '#0e7d74',
      },
    };
    const c = copy[input.decision];
    const notesHtml = input.notes?.trim()
      ? `<p style="background:#f8fafc;border-left:4px solid ${c.color};padding:10px 14px;"><strong>Note from CIEL PK:</strong> ${this.escHtmlPlain(input.notes.trim())}</p>`
      : '';
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color:${c.color};">${c.headline}</h2>
        <p><strong>${orgEsc}</strong></p>
        <p>${c.body}</p>
        ${notesHtml}
        <div style="text-align:center;margin:28px 0;">
          <a href="${this.buildFrontendLink('/login', {})}" style="background-color:${c.color};color:white;padding:12px 25px;text-decoration:none;border-radius:5px;font-weight:bold;">Open CIEL PK</a>
        </div>
        <p style="font-size:13px;color:#666;">Questions? <a href="mailto:support@cielpk.com">support@cielpk.com</a></p>
      </div>
    `;
    try {
      await this.sendMailReliable({ from, to, subject: c.subject, html });
    } catch (error) {
      this.logger.error(
        `Failed organization decision email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  async sendPasswordResetEmail(to: string, resetLink: string) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Reset your CIEL PK password</h2>
        <p>We received a request to reset the password for your Community Impact Education Lab (CIEL PK) account.</p>
        <p>Use the button below to choose a new password. For security, this link expires after one hour.</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${resetLink}" style="background-color: #4CAF50; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Reset Password</a>
        </div>
        <p style="color: #666; font-size: 14px;">If the button doesn't work, you can copy and paste this link into your browser:</p>
        <p style="color: #2563eb; font-size: 14px; word-break: break-all;">${resetLink}</p>
        <p style="font-size: 12px; color: #999; margin-top: 30px;">If you did not request a password reset, you can ignore this message. Your password will stay the same. For concerns, contact <a href="mailto:support@cielpk.com">support@cielpk.com</a>.</p>
        <p style="margin-top:24px;font-size:13px;color:#666;">Regards,<br><strong>CIEL PK</strong> (Community Impact Education Lab)</p>
      </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: 'Reset your CIEL PK password',
        html,
      });
      this.logger.log(`Password reset email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send password reset email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  /** Absolute password-reset URL built from FRONTEND_URL (same base every other email uses). */
  buildPasswordResetLink(token: string): string {
    return this.buildFrontendLink('/reset-password', { token });
  }

  async sendExecutingOrganizationVerificationEmail(
    to: string,
    projectTitle: string,
    signInPortalLink: string,
  ) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const titleEsc = this.escHtmlPlain(projectTitle);

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Executing Organization Verification Required</h2>
        <p>An opportunity has been submitted on CIEL PK and your organization was listed as the executing organization.</p>
        <p><strong>Opportunity:</strong> ${titleEsc}</p>
        <p><strong>Important:</strong> sign in to CIEL PK using <strong>this same email address</strong>, open the opportunity under <strong>Partner → My requests</strong>, review the details, then click <strong>Confirm execution details</strong>. Verification is not done from a public link.</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${signInPortalLink}" style="background-color: #4CAF50; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Sign in to CIEL PK</a>
        </div>
        <p style="color: #666; font-size: 14px;">If the button does not work, copy and paste this URL into your browser:</p>
        <p style="color: #2563eb; font-size: 14px; word-break: break-all;">${signInPortalLink}</p>
        <p style="font-size: 12px; color: #999; margin-top: 30px;">If you did not expect this email, you can ignore it or contact support.</p>
      </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `Execution verification required: ${projectTitle}`,
        html,
      });
      this.logger.log(
        `Executing organization verification email sent to ${to}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to send executing organization verification email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  /** QCI open event: the coordinating faculty member is asked to endorse before registration opens. */
  async sendQciOpenEventEndorsementRequest(input: {
    to: string;
    facultyName: string;
    leadName: string;
    eventId: string;
    title: string;
    eventDate: string;
    startTime: string;
    endTime: string;
    location: string;
    capacity: number;
    /** No-sign-in link token; without it the email links to the faculty dashboard (sign-in). */
    token?: string;
  }) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const e = (v: string) => this.escHtmlPlain(v);
    const facultyName = await this.facultyGreetingName(
      input.to,
      input.facultyName,
    );
    const dashboard = this.buildFrontendLink('/dashboard/faculty/quick-work', {
      event: input.eventId,
    });
    // With a token every button opens the no-sign-in page (the choice is confirmed there, so a
    // mail scanner opening the links decides nothing). Without one: the dashboard, as before.
    const tokenPath = input.token
      ? `/qci/endorse/${encodeURIComponent(input.token)}`
      : '';
    const link = tokenPath ? this.buildFrontendLink(tokenPath, {}) : dashboard;
    const revise = tokenPath
      ? this.buildFrontendLink(tokenPath, { do: 'revise' })
      : dashboard;
    const reject = tokenPath
      ? this.buildFrontendLink(tokenPath, { do: 'reject' })
      : dashboard;
    const footer = tokenPath
      ? `No sign-in needed: this link is for you only, so please do not forward this email. You can also decide from your <a href="${dashboard}" style="color: #2f3a8f;">CIEL PK faculty dashboard</a>.`
      : 'Sign in with this email address to see the event.';
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #2f3a8f;">Endorse an open event</h2>
        <p>Dear ${e(facultyName) || 'faculty member'},</p>
        <p>${e(input.leadName)} named you as coordinating faculty for a Quick Community Impact open event. Registration opens only after you endorse it, and you review the attendance record after the event.</p>
        <table style="width: 100%; border-collapse: collapse; font-size: 14px; margin: 12px 0;">
          <tr><td style="padding: 4px 0; color: #666;">Event</td><td style="padding: 4px 0;"><strong>${e(input.title)}</strong></td></tr>
          <tr><td style="padding: 4px 0; color: #666;">Date</td><td style="padding: 4px 0;">${e(input.eventDate)}, ${e(input.startTime)} to ${e(input.endTime)}</td></tr>
          <tr><td style="padding: 4px 0; color: #666;">Venue</td><td style="padding: 4px 0;">${e(input.location)}</td></tr>
          <tr><td style="padding: 4px 0; color: #666;">Capacity</td><td style="padding: 4px 0;">${input.capacity} students</td></tr>
        </table>
        <div style="text-align: center; margin: 26px 0 12px 0;">
          <a href="${link}" style="background-color: #2f3a8f; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Review and endorse</a>
        </div>
        ${
          tokenPath
            ? `<p style="text-align: center; font-size: 14px; margin: 14px 0 0 0;"><a href="${revise}" style="color: #2f3a8f; font-weight: bold;">Ask for changes</a>&nbsp;&nbsp;·&nbsp;&nbsp;<a href="${reject}" style="color: #b42318; font-weight: bold;">Reject</a></p>`
            : ''
        }
        <p style="font-size: 12px; color: #999; margin-top: 24px;">${footer}</p>
      </div>
    `;
    await this.sendMailReliable({
      from,
      to: input.to,
      subject: `Endorse open event: ${input.title}`.slice(0, 180),
      html,
    });
  }

  /** QCI open event: the lead submitted the event record; the coordinating faculty reviews it. */
  async sendQciOpenEventRecordReady(input: {
    to: string;
    facultyName: string;
    leadName: string;
    eventId: string;
    title: string;
    eventDate: string;
    attended: number;
    exceptions: number;
    sample: number;
  }) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const e = (v: string) => this.escHtmlPlain(v);
    const facultyName = await this.facultyGreetingName(
      input.to,
      input.facultyName,
    );
    const link = this.buildFrontendLink('/dashboard/faculty/quick-work', {
      event: input.eventId,
    });
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #2f3a8f;">Review an open event record</h2>
        <p>Dear ${e(facultyName) || 'faculty member'},</p>
        <p>${e(input.leadName)} submitted the record of <strong>${e(input.title)}</strong> (${e(input.eventDate)}). You review the event once, the ${input.exceptions} exceptions the lead resolved, and a random sample of ${input.sample} auto-verified students. ${input.attended} students attended.</p>
        <div style="text-align: center; margin: 26px 0 12px 0;">
          <a href="${link}" style="background-color: #2f3a8f; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Review the record</a>
        </div>
        <p style="font-size: 12px; color: #999; margin-top: 24px;">Hours count only after your approval and CIEL PK final approval.</p>
      </div>
    `;
    await this.sendMailReliable({
      from,
      to: input.to,
      subject: `Review open event record: ${input.title}`.slice(0, 180),
      html,
    });
  }

  /**
   * QCI open event: the named host organisation confirms the event took place, through a secure
   * link and a one-time code. No account needed.
   */
  async sendQciOpenEventHostConfirm(input: {
    to: string;
    host: string;
    title: string;
    eventDate: string;
    location: string;
    leadName: string;
    facultyName: string;
    token: string;
    code: string;
  }) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const e = (v: string) => this.escHtmlPlain(v);
    const link = this.buildFrontendLink(
      `/qci/host/${encodeURIComponent(input.token)}`,
      {},
    );
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #2f3a8f;">Please confirm a community event</h2>
        <p>Dear ${e(input.host) || 'host'},</p>
        <p>Students led by ${e(input.leadName)}, with ${e(input.facultyName)} as coordinating faculty, recorded a community event with your organisation as host. Please confirm it took place.</p>
        <table style="width: 100%; border-collapse: collapse; font-size: 14px; margin: 12px 0;">
          <tr><td style="padding: 4px 0; color: #666;">Event</td><td style="padding: 4px 0;"><strong>${e(input.title)}</strong></td></tr>
          <tr><td style="padding: 4px 0; color: #666;">Date</td><td style="padding: 4px 0;">${e(input.eventDate)}</td></tr>
          <tr><td style="padding: 4px 0; color: #666;">Venue</td><td style="padding: 4px 0;">${e(input.location)}</td></tr>
        </table>
        <p style="font-size: 15px;">Your one-time code: <strong style="font-size: 20px; letter-spacing: 3px;">${e(input.code)}</strong></p>
        <div style="text-align: center; margin: 26px 0 12px 0;">
          <a href="${link}" style="background-color: #2f3a8f; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Confirm the event</a>
        </div>
        <p style="font-size: 12px; color: #999; margin-top: 24px;">The code works for 7 days. If you did not host this event, ignore this email; nothing is confirmed without the code.</p>
      </div>
    `;
    await this.sendMailReliable({
      from,
      to: input.to,
      subject: `Confirm community event: ${input.title}`.slice(0, 180),
      html,
    });
  }

  /**
   * Sent to a partner contact after they approved, asked for changes on, or declined an opportunity
   * from their public review link: invites them to register so they can follow it with an account.
   */
  async sendPartnerJoinInvite(to: string, projectTitle: string) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const titleEsc = this.escHtmlPlain(projectTitle);
    const registerLink = this.buildFrontendLink('/signup', {
      role: 'ngo',
      email: to,
    });
    const loginLink = this.buildFrontendLink('/login', {});
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Join CIEL PK as a Community Partner</h2>
        <p>Thank you for reviewing this opportunity${titleEsc ? ` (<strong>${titleEsc}</strong>)` : ''}. Whether you approved it, requested changes, or declined it, we’d love to welcome your organisation to CIEL PK.</p>
        <p>Register to build your community engagement record and keep track of the impact you’re making with students and universities.</p>
        <div style="text-align: center; margin: 30px 0 12px 0;">
          <a href="${registerLink}" style="background-color: #4CAF50; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Register as a Community Partner</a>
        </div>
        <p style="text-align: center; font-size: 13px; color: #555; margin: 0 0 24px 0;">Already registered? <a href="${loginLink}" style="color: #2563eb;">Sign in to CIEL PK</a></p>
        <p style="font-size: 12px; color: #999; margin-top: 30px;">If you did not expect this email, you can ignore it or contact support.</p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: 'Join CIEL PK as a Community Partner',
        html,
      });
      this.logger.log(`Partner join invite email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send partner join invite email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  async sendPartnerOpportunityNotice(
    to: string,
    projectTitle: string,
    options?: {
      /** Replaces the generic "your email appears on the record" lead — plain text, escaped here. */
      leadText?: string;
      /** Extra plain-text line after the lead (e.g. when the approval link will follow). */
      nextStepText?: string;
    },
  ) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const titleEsc = this.escHtmlPlain(projectTitle);
    const dashboardLink = this.buildFrontendLink('/login', {});
    // A partner named on a student's opportunity usually has no CIEL account yet, so the main
    // action is registering (email pre-filled, organisation role); signing in stays one tap away.
    const registerLink = this.buildFrontendLink('/signup', {
      role: 'ngo',
      email: to,
    });
    const leadHtml = options?.leadText?.trim()
      ? `<p>${this.escHtmlPlain(options.leadText.trim())}</p>`
      : `<p>Your email address appears on the record for <strong>${titleEsc}</strong> on CIEL PK (Community Impact Education Lab).</p>`;
    const nextStepHtml = options?.nextStepText?.trim()
      ? `<p><strong>${this.escHtmlPlain(options.nextStepText.trim())}</strong></p>`
      : '';

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">You are listed on a CIEL PK opportunity</h2>
        ${leadHtml}
        ${nextStepHtml}
        <p>If you have a partner or liaison role for this activity, create a CIEL PK partner account with this email address to review the details and complete any steps assigned to you.</p>
        <div style="text-align: center; margin: 30px 0 12px 0;">
          <a href="${registerLink}" style="background-color: #4CAF50; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Create your partner account</a>
        </div>
        <p style="text-align: center; font-size: 13px; color: #555; margin: 0 0 24px 0;">Already registered? <a href="${dashboardLink}" style="color: #2563eb;">Sign in to CIEL PK</a></p>
        <p style="font-size: 12px; color: #999; margin-top: 30px;">If you did not expect this email, you can ignore it or contact support.</p>
      </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `CIEL PK — you are referenced on: ${projectTitle}`,
        html,
      });
      this.logger.log(`Partner opportunity notice email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send partner opportunity notice email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  async sendTeamMemberOtp(to: string, otp: string) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';

    const html = `
      <div style="font-family: Arial, sans-serif; text-align: center; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Team verification code</h2>
        <p>Your one-time verification code for CIEL PK is:</p>
        <h1 style="color: #2563eb; letter-spacing: 5px; font-size: 48px; margin: 20px 0;">${otp}</h1>
        <p style="color: #666;">This code expires in 10 minutes. If it expires, request a new code from the verification screen.</p>
        <p style="font-size: 12px; color: #999; margin-top: 30px;">If you did not request this code, you can ignore this email.</p>
      </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: 'Your CIEL PK team verification code',
        html,
      });
      this.logger.log(`OTP email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send OTP email to ${to}`,
        (error as Error).stack,
      );
      throw error;
    }
  }

  async sendTeamMemberInvite(to: string) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const loginLink = this.buildFrontendLink('/login', {});

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">You have been added to a project team</h2>
        <p>A fellow student has added you as a team member for an opportunity on CIEL PK.</p>
        <p>Sign in with this email address to confirm your role and access the project workspace.</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${loginLink}" style="background-color: #4CAF50; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Sign in to CIEL PK</a>
        </div>
        <p style="font-size:13px;color:#666;">Questions? <a href="mailto:support@cielpk.com">support@cielpk.com</a></p>
        <p>Best regards,<br><strong>The CIEL PK Team</strong></p>
      </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: 'A student added you to their team on CIEL PK',
        html,
      });
      this.logger.log(`Team invite email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send team invite email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /** Real, clickable team-member invite for Course Project / FYP / Startup-Business path reports —
   * the recipient must sign in with this exact email and click "Accept" before the report links to
   * their dashboard. Distinct from sendTeamMemberInvite above, which is a login-only nudge for the
   * unrelated Opportunities team-formation flow. */
  async sendPathTeamInvite(
    to: string,
    params: {
      memberName?: string;
      inviterName: string;
      kindLabel: string;
      title: string;
      token: string;
    },
  ) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const inviteLink = this.buildFrontendLink('/verify/team-invite', {
      token: params.token,
    });
    const memberGreeting = this.escapeHtml(params.memberName || 'there');
    const inviterName = this.escapeHtml(
      params.inviterName || 'A fellow student',
    );
    const kindLabel = this.escapeHtml(params.kindLabel);

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <p>Dear ${memberGreeting},</p>
        <p>Your group member, <strong>${inviterName}</strong>, has created a ${kindLabel} on <strong>CIEL PK</strong> and added you as a group member.</p>
        <p>Nothing appears on your dashboard until you accept — click below and sign in (or create an account) with this email address.</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${inviteLink}" style="background-color: #4CAF50; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Review &amp; accept invite</a>
        </div>
        <p style="font-size:13px;color:#666;">This link expires in 30 days. If you weren't expecting this, you can ignore this email — nothing is linked to your account until you accept.</p>
        <p>Best regards,<br><strong>CIEL PK Team</strong></p>
      </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `${params.inviterName || 'A fellow student'} added you as a group member on CIEL PK`,
        html,
      });
      this.logger.log(`Path team invite email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send path team invite email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  /**
   * One-time team roster notice: who joined and/or who left a project team. Sent to every member
   * of the team (the newly added get their own "you were added" mail instead) and, when the lead
   * removed someone, to that person.
   */
  async sendTeamRosterChanged(params: {
    to: string;
    projectTitle: string;
    projectId: string;
    teamDisplayName?: string | null;
    leadName: string;
    added: string[];
    removed: string[];
    /** The recipient is the person who was removed. */
    youWereRemoved?: boolean;
  }) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const titleEsc = this.escHtmlPlain(params.projectTitle || 'your project');
    const leadEsc = this.escHtmlPlain(
      params.leadName?.trim() || 'Your team lead',
    );
    const list = (names: string[]) =>
      names.map((n) => `<li>${this.escHtmlPlain(n)}</li>`).join('');
    const teamLine = params.teamDisplayName?.trim()
      ? `<p>Team: <strong>${this.escHtmlPlain(params.teamDisplayName.trim())}</strong></p>`
      : '';
    const link = this.buildFrontendLink(
      params.youWereRemoved
        ? '/dashboard/student/paths/community-service'
        : `/dashboard/student/projects/${encodeURIComponent(params.projectId)}/participation`,
      {},
    );
    const heading = params.youWereRemoved
      ? 'You were removed from a project team'
      : 'Your project team changed';
    const body = params.youWereRemoved
      ? `<p>${leadEsc} removed you from the team on <strong>${titleEsc}</strong> on CIEL PK. Your logged attendance on this project no longer counts towards its report. If this is a mistake, contact your team lead.</p>`
      : `<p>${leadEsc} updated the team on <strong>${titleEsc}</strong>:</p>` +
        (params.added.length
          ? `<p><strong>Joined</strong></p><ul>${list(params.added)}</ul>`
          : '') +
        (params.removed.length
          ? `<p><strong>Left the team</strong></p><ul>${list(params.removed)}</ul>`
          : '') +
        '<p>This is a one-time notice so everyone on the team knows who is on it now.</p>';
    const subject = params.youWereRemoved
      ? `You were removed from the team on ${params.projectTitle}`
      : `Team update on ${params.projectTitle}: ${[
          params.added.length ? `${params.added.length} joined` : '',
          params.removed.length ? `${params.removed.length} left` : '',
        ]
          .filter(Boolean)
          .join(', ')}`;
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">${heading}</h2>
        ${body}
        ${teamLine}
        <div style="text-align: center; margin: 30px 0;">
          <a href="${link}" style="background-color: #0e7d74; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">${params.youWereRemoved ? 'Open Community Service' : 'Open member portal'}</a>
        </div>
        <p>Best regards,<br><strong>The CIEL PK Team</strong></p>
      </div>
    `;
    try {
      await this.sendMailReliable({ from, to: params.to, subject, html });
      this.logger.log(`Team roster change email sent to ${params.to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send team roster change email to ${params.to}`,
        (error as Error).stack,
      );
    }
  }

  async sendTeamMemberAddedToProject(params: {
    to: string;
    leadName: string;
    projectTitle: string;
    teamDisplayName?: string | null;
    projectId: string;
  }) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const portalLink = this.buildFrontendLink(
      `/dashboard/student/projects/${encodeURIComponent(params.projectId)}/participation`,
      {},
    );
    const leadEsc = this.escHtmlPlain(
      params.leadName?.trim() || 'Your team lead',
    );
    const titleEsc = this.escHtmlPlain(params.projectTitle);
    const teamLine = params.teamDisplayName?.trim()
      ? `<p>Team: <strong>${this.escHtmlPlain(params.teamDisplayName.trim())}</strong></p>`
      : '';

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">You were added to a project team</h2>
        <p>${leadEsc} added you to <strong>${titleEsc}</strong> on CIEL PK.</p>
        ${teamLine}
        <p>Open your member portal to log attendance. Your team lead submits the final report.</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${portalLink}" style="background-color: #4CAF50; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Open member portal</a>
        </div>
        <p style="font-size:13px;color:#666;">Questions? <a href="mailto:support@cielpk.com">support@cielpk.com</a></p>
        <p>Best regards,<br><strong>The CIEL PK Team</strong></p>
      </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to: params.to,
        subject: `${params.leadName} added you to ${params.projectTitle}`,
        html,
      });
      this.logger.log(`Team member added email sent to ${params.to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send team member added email to ${params.to}`,
        (error as Error).stack,
      );
    }
  }

  async sendFacultyApprovalRequest(
    to: string,
    studentName: string,
    projectTitle: string,
    participationId: string,
    /** Dashboard page the button opens after sign-in (join applications for a new application). */
    dashboardPath?: string,
    /** Greeting name; when absent the name on the faculty's CIEL PK account is used. */
    facultyName?: string | null,
  ) {
    // Accepted for call-site compatibility; the email links to the approvals list, not one record.
    void participationId;
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const approvalsLink = dashboardPath
      ? this.buildFrontendLink('/login', { next: dashboardPath })
      : this.buildFrontendLink('/dashboard/faculty/approvals', {});
    // Name the page the button opens, so the faculty member finds the request without the link.
    const pageName = (dashboardPath ?? '').includes('join-applications')
      ? 'Join Application Approvals'
      : 'Opportunity Request Approvals';
    const studentEsc = this.escHtmlPlain(
      studentName?.trim() ? studentName.trim() : 'Student',
    );
    const titleEsc = this.escHtmlPlain(projectTitle);
    const dearEsc = this.escHtmlPlain(
      (await this.facultyGreetingName(to, facultyName)) || 'Faculty Colleague',
    );

    const html = `
        <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; max-width: 600px; margin: 0 auto; padding: 30px; border: 1px solid #f0f0f0; border-radius: 12px; background-color: #ffffff; color: #333;">
            <div style="text-align: center; margin-bottom: 25px;">
                <h2 style="color: #2c3e50; margin-bottom: 5px;">Action required: student opportunity approval</h2>
                <div style="width: 50px; height: 3px; background: #4CAF50; margin: 0 auto;"></div>
            </div>

            <p>Dear ${dearEsc},</p>
            <p>Greetings from <strong>Community Impact Education Lab (CIEL PK)</strong>.</p>

            <p>Your student <strong>${studentEsc}</strong> has applied for a verified community engagement opportunity on CIEL PK and has named you as the <strong>primary faculty supervisor</strong>.</p>

            <div style="background-color: #f9f9f9; padding: 15px; border-left: 4px solid #4CAF50; margin: 20px 0;">
                <p style="margin: 0;"><strong>Opportunity title:</strong> ${titleEsc}</p>
            </div>

            <p>Please sign in with the same email address this message was sent to, open <strong>${pageName}</strong>, and approve the request or return it with feedback so the workflow can continue.</p>

            <div style="text-align: center; margin: 35px 0;">
                <a href="${approvalsLink}" style="background-color: #4CAF50; color: white; padding: 14px 30px; text-decoration: none; border-radius: 8px; font-weight: bold; font-size: 16px; display: inline-block; box-shadow: 0 4px 6px rgba(76, 175, 80, 0.2);">Open approvals in CIEL PK</a>
            </div>

            <p>Until you approve (or the request is withdrawn), the student cannot move to the next steps in our verification process.</p>

            <p>Thank you for supporting structured, evidenced community learning.</p>

            <p style="margin-top: 40px; border-top: 1px solid #eee; padding-top: 20px;">
                Warm regards,<br>
                <span style="color: #4CAF50; font-weight: bold;">CIEL PK Team</span><br>
                <span style="font-size: 13px; color: #64748b;">Community Impact Education Lab</span>
            </p>
        </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `CIEL PK — approval needed from faculty: ${projectTitle}`,
        html,
      });
      this.logger.log(`Faculty approval request email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send faculty approval request email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  async sendFacultyCollaboratorNotice(
    to: string,
    studentName: string,
    projectTitle: string,
    /** Greeting name; when absent the name on the faculty's CIEL PK account is used. */
    facultyName?: string | null,
  ) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const dashboardLink = this.buildFrontendLink(
      '/dashboard/faculty/my-opportunities',
      {},
    );
    const studentEsc = this.escHtmlPlain(
      studentName?.trim() ? studentName.trim() : 'Student',
    );
    const titleEsc = this.escHtmlPlain(projectTitle);
    const dearEsc = this.escHtmlPlain(
      (await this.facultyGreetingName(to, facultyName)) || 'Faculty Colleague',
    );
    const html = `
        <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; max-width: 600px; margin: 0 auto; padding: 30px; border: 1px solid #f0f0f0; border-radius: 12px; background-color: #ffffff; color: #333;">
            <div style="text-align: center; margin-bottom: 25px;">
                <h2 style="color: #2c3e50; margin-bottom: 5px;">You are listed as a collaborating supervisor</h2>
                <div style="width: 50px; height: 3px; background: #3498db; margin: 0 auto;"></div>
            </div>

            <p>Dear ${dearEsc},</p>
            <p>Greetings from <strong>Community Impact Education Lab (CIEL PK)</strong>.</p>

            <p>You are recorded as a <strong>secondary / collaborating faculty supervisor</strong> on this opportunity:</p>

            <div style="background-color: #f9f9f9; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #3498db;">
                <p style="margin: 0 0 10px 0;"><strong>Student:</strong> ${studentEsc}</p>
                <p style="margin: 0;"><strong>Opportunity:</strong> ${titleEsc}</p>
            </div>

            <p>You may follow progress on CIEL PK for coordination. <strong>Primary supervisor approval</strong> is what advances the verification workflow; your role is supporting visibility unless your institution assigns you additional duties.</p>

            <div style="text-align: center; margin: 28px 0;">
                <a href="${dashboardLink}" style="background-color: #3498db; color: white; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-weight: bold;">Open My Opportunities</a>
            </div>

            <p>Thank you for supporting verified community engagement.</p>

            <p style="margin-top: 40px; border-top: 1px solid #eee; padding-top: 20px;">
                Warm regards,<br>
                <span style="color: #2c3e50; font-weight: bold;">CIEL PK Team</span>
            </p>
        </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `CIEL PK — collaborating supervisor (${projectTitle})`,
        html,
      });
      this.logger.log(`Faculty collaborator notice email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send faculty collaborator notice email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  async sendApplicationSubmitted(
    to: string,
    studentName: string,
    projectTitle: string,
  ) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const studentEsc = this.escHtmlPlain(
      studentName?.trim() ? studentName.trim() : 'there',
    );
    const titleEsc = this.escHtmlPlain(projectTitle);
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
            <h2 style="color: #333;">We received your application</h2>
            <p>Dear ${studentEsc},</p>
            <p>Your application for <strong>${titleEsc}</strong> on CIEL PK is submitted and saved securely.</p>
            <p>Your primary faculty supervisor will review it and either approve your participation or return it with feedback. You will receive another email when the status changes.</p>
            <p><strong>Current status:</strong> Pending faculty approval</p>
            <p>Best regards,<br><strong>CIEL PK Team</strong><br><span style="font-size:13px;color:#666;">Community Impact Education Lab</span></p>
        </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `CIEL PK — application received (pending faculty): ${projectTitle}`,
        html,
      });
      this.logger.log(
        `Application submission confirmation email sent to ${to}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to send application submission confirmation email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  async sendHoursLoggingReminder(
    to: string,
    studentName: string,
    projectTitle: string,
  ) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const studentEsc = this.escHtmlPlain(
      studentName?.trim() ? studentName.trim() : 'there',
    );
    const titleEsc = this.escHtmlPlain(projectTitle);
    const dashboardLink = this.buildFrontendLink(
      '/dashboard/student/engagement',
      {},
    );
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
            <h2 style="color: #333;">Log your volunteer hours</h2>
            <p>Dear ${studentEsc},</p>
            <p>We haven't received any verified hours yet for <strong>${titleEsc}</strong>. Please submit your timesheet so your contribution can be reviewed and verified.</p>
            <div style="text-align: center; margin: 30px 0;">
                <a href="${dashboardLink}" style="background-color: #4CAF50; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Log my hours</a>
            </div>
            <p>Best regards,<br><strong>CIEL PK Team</strong><br><span style="font-size:13px;color:#666;">Community Impact Education Lab</span></p>
        </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `CIEL PK — reminder: log your hours for ${projectTitle}`,
        html,
      });
      this.logger.log(`Hours logging reminder email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send hours logging reminder email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  async sendFacultyInvite(
    to: string,
    studentName: string,
    projectName: string,
    /** Greeting name (e.g. the supervisor name the student typed); else the account name, if any. */
    facultyName?: string | null,
  ) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const signupLink = this.buildFrontendLink('/signup', {
      role: 'faculty',
      email: to,
    });
    const studentEsc = this.escHtmlPlain(
      studentName?.trim() ? studentName.trim() : 'A student',
    );
    const projectEsc = this.escHtmlPlain(projectName);
    const dearEsc = this.escHtmlPlain(
      (await this.facultyGreetingName(to, facultyName)) || 'Faculty Colleague',
    );

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <p>Dear ${dearEsc},</p>
        <p>Greetings from <strong>Community Impact Education Lab (CIEL PK)</strong>.</p>
        <p><strong>${studentEsc}</strong> has nominated you as <strong>faculty supervisor</strong> for the opportunity <strong>${projectEsc}</strong> on our verified community-engagement platform.</p>
        <p>In this role you review opportunities and student participation, provide institutional oversight, and help ensure hours and impact are documented to a consistent standard.</p>
        <p>If you already use CIEL PK, sign in with this email address. If you are new, create your faculty account using the link below (your email is prefilled where supported):</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${signupLink}" style="background-color: #4CAF50; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Complete faculty registration</a>
        </div>
        <p>For assistance, write to <a href="mailto:support@cielpk.com">support@cielpk.com</a>.</p>
        <p>Warm regards,<br><strong>CIEL PK Team</strong></p>
      </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `CIEL PK — faculty supervisor invitation (${projectName})`,
        html,
      });
      this.logger.log(`Faculty invite email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send faculty invite email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  /**
   * Liaison/partner verification links: default to marketing site (FRONTEND_URL + FRONTEND_VERIFY_PATH).
   * The frontend page should call GET/POST {API}/api/v1/verifications/verify with the token (Bearer JWT when
   * auth is required: see isProjectVerificationAuthRequired — production defaults to required unless
   * VERIFICATION_REQUIRE_AUTH=false).
   * Set VERIFICATION_EMAIL_LINK=api to put the API URL in the email instead (no frontend page needed).
   */
  /**
   * Name for a faculty email's "Dear …" line: the name the caller passed, else the name on the
   * CIEL PK account registered with this email, else '' (the template keeps its generic greeting).
   * Never throws: a failed lookup only costs the personal greeting, never the email.
   */
  private async facultyGreetingName(
    to: string,
    given?: string | null,
  ): Promise<string> {
    const name = String(given ?? '').trim();
    if (name) return name;
    const email = String(to ?? '')
      .trim()
      .toLowerCase();
    if (!email || !this.dataSource?.isInitialized) return '';
    try {
      const rows: unknown = await this.dataSource.query(
        'SELECT name FROM users WHERE lower(email) = $1 LIMIT 1',
        [email],
      );
      const first = Array.isArray(rows)
        ? (rows[0] as { name?: unknown } | undefined)
        : undefined;
      const found = typeof first?.name === 'string' ? first.name.trim() : '';
      // An account whose name was never set can hold the email itself; that is no greeting.
      return found && !found.includes('@') ? found : '';
    } catch (error) {
      this.logger.warn(
        `Faculty name lookup for the email greeting failed: ${(error as Error).message}`,
      );
      return '';
    }
  }

  private escHtmlPlain(s: string): string {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  private opportunityVerificationDetailsHtml(
    details?: OpportunityVerificationEmailDetails,
  ): string {
    if (!details) return '';
    const rows: [string, string | undefined][] = [
      ['Reference ID', details.publicCode],
      ['Student', details.studentName],
      ['Student university', details.studentUniversity],
      ['Posted by (faculty)', details.facultyAuthorName],
      ['Faculty email', details.facultyAuthorEmail],
      ['Supervision', details.facultySupervisionLine],
      ['Host / partner organization', details.partnerOrganization],
      ['Activity format', details.executionSummary],
      ['Mode', details.mode],
      ['Project types', details.typesLine],
      ['Timeline', details.timelineSummary],
      ['Location', details.locationSummary],
      ['SDG', details.sdgLabel],
      ['Objectives (summary)', details.objectivesPreview],
    ];
    const filtered = rows.filter(([, v]) => v && String(v).trim());
    if (!filtered.length) return '';
    const body = filtered
      .map(
        ([k, v]) =>
          `<tr><td style="padding:8px 14px 8px 0;vertical-align:top;color:#64748b;font-size:13px;width:38%;">${this.escHtmlPlain(k)}</td><td style="padding:8px 0;color:#0f172a;font-size:14px;">${this.escHtmlPlain(String(v).trim())}</td></tr>`,
      )
      .join('');
    return `
    <table role="presentation" width="100%" style="border-collapse:collapse;margin:20px 0;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;">
      <tbody>${body}</tbody>
    </table>`;
  }

  private verificationSignInHintHtml(): string {
    return `<p style="font-size:13px;color:#475569;margin:16px 0 0 0;line-height:1.5;"><strong>Signing in:</strong> If the site asks you to log in before approving, use the <strong>same email address</strong> this message was sent to, then use the button below (or open the link again after signing in).</p>`;
  }

  private buildFrontendLink(
    pathname: string,
    params: Record<string, string | undefined>,
  ): string {
    const frontend = (
      this.configService.get<string>('FRONTEND_URL') || 'https://cielpk.com'
    ).replace(/\/+$/, '');
    const path = pathname.startsWith('/') ? pathname : `/${pathname}`;
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value) search.set(key, value);
    }
    const query = search.toString();
    return `${frontend}${path}${query ? `?${query}` : ''}`;
  }

  private buildProjectVerificationLink(
    token: string,
    options?: { mode?: 'frontend' | 'api'; path?: string; returnTo?: string },
  ): string {
    const enc = encodeURIComponent(token);
    const linkTarget = (
      options?.mode ||
      this.configService.get<string>('VERIFICATION_EMAIL_LINK') ||
      'frontend'
    ).toLowerCase();
    if (linkTarget === 'api') {
      const raw =
        this.configService.get<string>('API_URL') || 'https://api.cielpk.com';
      const base = raw.replace(/\/+$/, '');
      const withApiV1 = base.endsWith('/api/v1') ? base : `${base}/api/v1`;
      return `${withApiV1}/verifications/verify?token=${enc}`;
    }
    return this.buildFrontendLink(
      options?.path ||
        this.configService.get<string>('FRONTEND_VERIFY_PATH') ||
        '/verify-project',
      {
        token,
        returnTo: options?.returnTo,
      },
    );
  }

  async sendLiaisonVerification(
    to: string,
    projectTitle: string,
    token: string,
  ) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const verifyLink = this.buildProjectVerificationLink(token);

    const titleEsc = this.escHtmlPlain(projectTitle);
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Confirm your role as institutional liaison</h2>
        <p>Dear Colleague,</p>
        <p>A student on CIEL PK has named you as the <strong>institutional liaison</strong> for <strong>${titleEsc}</strong>.</p>
        <p>Please use the secure link below to review the record and confirm whether your institution recognises this arrangement. The link may ask you to sign in with the same email address this notification was sent to.</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${verifyLink}" style="background-color: #4CAF50; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Review and verify</a>
        </div>
        <p style="font-size: 12px; color: #999; margin-top: 30px;">If you did not expect this request, you may disregard this message or contact <a href="mailto:support@cielpk.com">support@cielpk.com</a>.</p>
        <p style="margin-top:20px;">Regards,<br><strong>CIEL PK Team</strong></p>
      </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `CIEL PK — liaison verification: ${projectTitle}`,
        html,
      });
      this.logger.log(`Liaison verification email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send liaison verification email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  /**
   * Why a reviewer is getting this verification email again. Every round issues a fresh link, so
   * the email must say so in visible text and under a different subject — Gmail threads a
   * repeat of the same subject + body with the first email and collapses it as "trimmed
   * content", which reads as a blank email.
   */
  private reviewerEmailContextBlock(
    context: ReviewerEmailContext | undefined,
    reviewerWord: 'faculty' | 'partner',
  ): string {
    if (!context) return '';
    const when = context.feedbackAt
      ? new Date(context.feedbackAt).toLocaleString('en-GB', {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        })
      : '';
    const box =
      'margin: 0 0 20px 0; padding: 12px 14px; border-radius: 8px; background: #fff7ed; border-left: 4px solid #d97706; font-size: 14px; color: #7c2d12;';
    if (context.kind === 'resubmission') {
      const version =
        context.version && context.version > 1 ? context.version : 2;
      const feedback = context.previousFeedback?.trim()
        ? `<p style="margin: 8px 0 0 0;"><strong>Your feedback was:</strong> &ldquo;${this.escHtmlPlain(context.previousFeedback.trim())}&rdquo;</p>`
        : '';
      return `<div style="${box}"><p style="margin: 0;"><strong>Revised version (v${version}) &mdash; resubmitted after your revision request${when ? ` of ${this.escHtmlPlain(when)}` : ''}.</strong> The creator has updated this opportunity; please review the revised version and give your ${reviewerWord} decision.</p>${feedback}<p style="margin: 8px 0 0 0;">This email carries a <strong>new review link</strong>. The link in the earlier email no longer works.</p></div>`;
    }
    const sent = new Date().toLocaleString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
    return `<div style="${box}"><p style="margin: 0;"><strong>Reminder (sent ${this.escHtmlPlain(sent)}):</strong> this opportunity is still waiting for your ${reviewerWord} decision. The button below is the current review link.</p></div>`;
  }

  private reviewerEmailSubject(
    base: string,
    projectTitle: string,
    context: ReviewerEmailContext | undefined,
    revisedWord: string,
  ): string {
    if (context?.kind === 'resubmission') {
      const version =
        context.version && context.version > 1 ? context.version : 2;
      return `CIEL PK — revised opportunity (v${version}) ready for ${revisedWord}: ${projectTitle}`;
    }
    if (context?.kind === 'reminder') {
      return `Reminder — ${base}: ${projectTitle}`;
    }
    return `${base}: ${projectTitle}`;
  }

  async sendPartnerVerification(
    to: string,
    projectTitle: string,
    token: string,
    details?: OpportunityVerificationEmailDetails,
    options?: {
      returnTo?: string;
      path?: string;
      introText?: string;
      ctaLabel?: string;
      context?: ReviewerEmailContext;
    },
  ) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const verifyLink = this.buildProjectVerificationLink(token, {
      mode: 'frontend',
      path: options?.path || '/verify-project',
      returnTo: options?.returnTo,
    });
    const titleEsc = this.escHtmlPlain(projectTitle);
    const contextBlock = this.reviewerEmailContextBlock(
      options?.context,
      'partner',
    );
    const customLead = options?.introText?.trim();
    const postFacultyContext = !!customLead;
    const ctaLabel = (options?.ctaLabel || 'View Opportunity Details').trim();

    const partnerGreetingRaw =
      details?.partnerRecipientName?.trim() ||
      details?.partnerOrganization?.trim() ||
      'Partner';
    const dearPartner = this.escHtmlPlain(partnerGreetingRaw);

    const submittedByRaw =
      details?.studentName?.trim() || details?.facultyAuthorName?.trim() || '';
    const submittedByEsc = submittedByRaw
      ? this.escHtmlPlain(submittedByRaw)
      : '—';

    const institutionRaw =
      details?.institutionName?.trim() ||
      details?.studentUniversity?.trim() ||
      '';
    const institutionEsc = institutionRaw
      ? this.escHtmlPlain(institutionRaw)
      : '—';

    const facultySupervisorRaw =
      details?.facultyReviewerName?.trim() ||
      details?.facultySupervisionLine?.trim() ||
      details?.facultyAuthorName?.trim() ||
      '';
    const facultySupervisorEsc = facultySupervisorRaw
      ? this.escHtmlPlain(facultySupervisorRaw)
      : '—';

    const typeEsc = details?.typesLine?.trim()
      ? this.escHtmlPlain(details.typesLine.trim())
      : '—';
    const modeLabel = this.formatModeForFacultyEmail(details?.mode);
    const durationEsc = details?.timelineSummary?.trim()
      ? this.escHtmlPlain(details.timelineSummary.trim())
      : '—';
    const volunteersEsc = details?.volunteersRequired?.trim()
      ? this.escHtmlPlain(details.volunteersRequired.trim())
      : '—';

    const studentSubmittedLead = `<p style="margin: 0 0 16px 0;">A student has submitted a community engagement opportunity on CIEL PK and has listed your organization as the project partner.</p>
        <p style="margin: 0 0 20px 0;">You are requested to review the opportunity details and verify your involvement in this project.</p>`;
    const facultyOrNeutralLead = `<p style="margin: 0 0 16px 0;">A community engagement opportunity on CIEL PK lists your organization as the project partner.</p>
        <p style="margin: 0 0 20px 0;">You are requested to review the opportunity details and verify your involvement in this project.</p>`;
    const defaultLead =
      details?.studentName?.trim() ||
      details?.institutionName?.trim() ||
      details?.studentUniversity?.trim()
        ? studentSubmittedLead
        : facultyOrNeutralLead;
    const leadParagraph = postFacultyContext
      ? `<p style="margin: 0 0 16px 0;">${customLead}</p>`
      : defaultLead;

    const showFacultyPrerequisite =
      !postFacultyContext && !!details?.studentName?.trim();
    const facultyFirstNote = showFacultyPrerequisite
      ? `<p style="font-size: 13px; color: #4b5563; margin: 0 0 20px 0;">Please note that verification may only proceed after the faculty supervisor has approved this opportunity.</p>`
      : '';

    const html = `
      <div style="font-family: Arial, Helvetica, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 10px; color: #1f2937; line-height: 1.55;">
        <p style="margin: 0 0 16px 0;">Dear ${dearPartner},</p>
        ${contextBlock}
        ${leadParagraph}
        <p style="margin: 0 0 8px 0; font-weight: bold; color: #111827;">Opportunity Summary</p>
        <ul style="margin: 0 0 20px 0; padding-left: 20px; color: #374151;">
          <li style="margin-bottom: 6px;"><strong>Project Title:</strong> ${titleEsc}</li>
          ${details?.publicCode?.trim() ? `<li style="margin-bottom: 6px;"><strong>Opportunity ID:</strong> ${this.escHtmlPlain(details.publicCode.trim())}</li>` : ''}
          <li style="margin-bottom: 6px;"><strong>Submitted By:</strong> ${submittedByEsc}</li>
          <li style="margin-bottom: 6px;"><strong>Institution:</strong> ${institutionEsc}</li>
          <li style="margin-bottom: 6px;"><strong>Faculty Supervisor:</strong> ${facultySupervisorEsc}</li>
          <li style="margin-bottom: 6px;"><strong>Opportunity Type:</strong> ${typeEsc}</li>
          <li style="margin-bottom: 6px;"><strong>Mode:</strong> ${modeLabel}</li>
          <li style="margin-bottom: 6px;"><strong>Duration:</strong> ${durationEsc}</li>
          <li style="margin-bottom: 6px;"><strong>Volunteers Required:</strong> ${volunteersEsc}</li>
        </ul>
        ${facultyFirstNote}
        <p style="margin: 0 0 16px 0;">Please click the button below to review the full project details and confirm your organisation&rsquo;s involvement:</p>
        <div style="text-align: center; margin: 28px 0;">
          <a href="${verifyLink}" style="background-color: #16a34a; color: #ffffff; padding: 12px 28px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">${this.escHtmlPlain(ctaLabel)}</a>
        </div>
        <p style="font-size: 13px; color: #475569; margin: 0 0 16px 0; line-height: 1.5;"><strong>No account needed:</strong> this link opens the opportunity details directly — no sign-in required. If you do not recognise this project or partnership, you can simply ignore this email.</p>
        <p style="margin: 0 0 20px 0;">Your verification is required before CIEL PK can complete the approval chain for this opportunity.</p>
        <p style="margin: 0 0 4px 0;">Thank you for your collaboration.</p>
        <p style="margin: 20px 0 0 0;">Best regards,<br><strong>CIEL PK Team</strong></p>
        <p style="font-size: 12px; color: #9ca3af; margin-top: 24px;">If you are unaware of this, you may safely ignore this email.</p>
      </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: this.reviewerEmailSubject(
          'CIEL PK — partner verification requested',
          projectTitle,
          options?.context,
          'partner verification',
        ),
        html,
      });
      this.logger.log(`Partner verification email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send partner verification email to ${to}`,
        (error as Error).stack,
      );
      throw error;
    }
  }

  /** Faculty supervisor magic link for student-submitted opportunities (GET …/verifications/verify?token=…). */
  /** Notify student when their proposal is rejected from the faculty approvals queue. */
  async sendStudentOpportunityRejectedByFaculty(
    to: string,
    projectTitle: string,
    facultyFeedback?: string | null,
  ) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const esc = (s: string) =>
      String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const feedbackBlock =
      facultyFeedback && facultyFeedback.trim()
        ? `<p style="margin:16px 0 0 0;"><strong>Feedback from your faculty supervisor:</strong></p><p style="background:#f9fafb;border-left:4px solid #ef4444;padding:12px 14px;margin:8px 0 0 0;color:#374151;">${esc(
            facultyFeedback.trim(),
          )}</p>`
        : '';

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Update on your opportunity</h2>
        <p>Your faculty supervisor did not approve the following submission on CIEL PK:</p>
        <p style="font-size:16px;"><strong>${esc(projectTitle)}</strong></p>
        ${feedbackBlock}
        <p style="margin-top:20px;color:#555;">You can open your student dashboard, adjust the opportunity according to the feedback above, and resubmit if your programme allows revisions.</p>
        <p style="margin-top:24px;">Regards,<br><strong>CIEL PK Team</strong><br><span style="font-size:13px;color:#64748b;">Community Impact Education Lab</span></p>
      </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `CIEL PK — opportunity not approved: ${projectTitle}`,
        html,
      });
      this.logger.log(`Student faculty-rejection notice sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send student faculty-rejection email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  private formatModeForFacultyEmail(mode?: string): string {
    if (!mode || !String(mode).trim()) return '—';
    const m = String(mode).trim().toLowerCase();
    if (m.includes('remote')) return 'Remote';
    if (m.includes('hybrid')) return 'Hybrid';
    if (m.includes('on') && m.includes('site')) return 'On-site';
    if (m === 'on site' || m === 'onsite') return 'On-site';
    return this.escHtmlPlain(String(mode).trim());
  }

  async sendFacultyStudentOpportunityVerification(
    to: string,
    projectTitle: string,
    token: string,
    details?: OpportunityVerificationEmailDetails,
    options?: {
      returnTo?: string;
      path?: string;
      context?: ReviewerEmailContext;
    },
  ) {
    const contextBlock = this.reviewerEmailContextBlock(
      options?.context,
      'faculty',
    );
    const resubmitted = options?.context?.kind === 'resubmission';
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const verifyLink = this.buildProjectVerificationLink(token, {
      mode: 'frontend',
      path: options?.path || '/verify/faculty',
      returnTo: options?.returnTo,
    });
    const titleEsc = this.escHtmlPlain(projectTitle);
    const facultyGreetingName = await this.facultyGreetingName(
      to,
      details?.facultyReviewerName?.trim() ||
        details?.facultySupervisionLine?.split('·')[0]?.trim() ||
        '',
    );
    const dearLine = facultyGreetingName
      ? this.escHtmlPlain(facultyGreetingName)
      : 'Faculty Member';
    const studentName = details?.studentName?.trim()
      ? this.escHtmlPlain(details.studentName.trim())
      : '—';
    const institution =
      details?.institutionName?.trim() ||
      details?.studentUniversity?.trim() ||
      '';
    const institutionEsc = institution ? this.escHtmlPlain(institution) : '—';
    const department = details?.departmentName?.trim() || '';
    const departmentEsc = department ? this.escHtmlPlain(department) : '—';
    const typeEsc = details?.typesLine?.trim()
      ? this.escHtmlPlain(details.typesLine.trim())
      : '—';
    const modeLabel = this.formatModeForFacultyEmail(details?.mode);
    const durationEsc = details?.timelineSummary?.trim()
      ? this.escHtmlPlain(details.timelineSummary.trim())
      : '—';
    const volunteersEsc = details?.volunteersRequired?.trim()
      ? this.escHtmlPlain(details.volunteersRequired.trim())
      : '—';

    const html = `
      <div style="font-family: Arial, Helvetica, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 10px; color: #1f2937; line-height: 1.55;">
        <p style="margin: 0 0 16px 0;">Dear ${dearLine},</p>
        ${contextBlock}
        <p style="margin: 0 0 16px 0;">${
          resubmitted
            ? 'The student has resubmitted the opportunity you returned for revision on CIEL PK. You are listed as the faculty reviewer for this project.'
            : 'A student has submitted a new opportunity on CIEL PK and listed you as the faculty reviewer for this project.'
        }</p>
        <p style="margin: 0 0 20px 0;">${
          resubmitted
            ? 'You are requested to review the revised opportunity details and provide your approval decision.'
            : 'You are requested to review the opportunity details and provide your approval decision.'
        }</p>
        <p style="margin: 0 0 8px 0; font-weight: bold; color: #111827;">Opportunity Summary</p>
        <ul style="margin: 0 0 20px 0; padding-left: 20px; color: #374151;">
          <li style="margin-bottom: 6px;"><strong>Project Title:</strong> ${titleEsc}</li>
          ${details?.publicCode?.trim() ? `<li style="margin-bottom: 6px;"><strong>Opportunity ID:</strong> ${this.escHtmlPlain(details.publicCode.trim())}</li>` : ''}
          <li style="margin-bottom: 6px;"><strong>Submitted By:</strong> ${studentName}</li>
          <li style="margin-bottom: 6px;"><strong>Institution:</strong> ${institutionEsc}</li>
          <li style="margin-bottom: 6px;"><strong>Department:</strong> ${departmentEsc}</li>
          <li style="margin-bottom: 6px;"><strong>Opportunity Type:</strong> ${typeEsc}</li>
          <li style="margin-bottom: 6px;"><strong>Mode:</strong> ${modeLabel}</li>
          <li style="margin-bottom: 6px;"><strong>Duration:</strong> ${durationEsc}</li>
          <li style="margin-bottom: 6px;"><strong>Volunteers Required:</strong> ${volunteersEsc}</li>
        </ul>
        <p style="margin: 0 0 16px 0;">Please click the button below to view the complete opportunity details:</p>
        <div style="text-align: center; margin: 28px 0;">
          <a href="${verifyLink}" style="background-color: #16a34a; color: #ffffff; padding: 12px 28px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">View Opportunity Details</a>
        </div>
        ${this.verificationSignInHintHtml()}
        <p style="margin: 20px 0 8px 0;">After reviewing the full opportunity record, you may:</p>
        <ul style="margin: 0 0 20px 0; padding-left: 20px; color: #374151;">
          <li style="margin-bottom: 4px;"><strong>Approve</strong> to confirm the opportunity meets institutional expectations</li>
          <li style="margin-bottom: 4px;"><strong>Reject</strong> if it should not proceed under your supervision</li>
          <li style="margin-bottom: 4px;"><strong>Return for revision</strong> so the student can update specific sections</li>
        </ul>
        <p style="margin: 0 0 20px 0;">CIEL PK cannot advance partner verification or final publication until your decision (and any other required checks) are complete.</p>
        <p style="margin: 0 0 4px 0;">Thank you for your support.</p>
        <p style="margin: 20px 0 0 0;">Best regards,<br><strong>CIEL PK Team</strong></p>
        <p style="font-size: 12px; color: #9ca3af; margin-top: 24px;">If you did not expect this email, you can ignore it.</p>
      </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: this.reviewerEmailSubject(
          'CIEL PK — faculty approval requested',
          projectTitle,
          options?.context,
          'your approval',
        ),
        html,
      });
      this.logger.log(
        `Faculty student-opportunity verification email sent to ${to}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to send faculty verification email to ${to}`,
        (error as Error).stack,
      );
      throw error;
    }
  }

  /**
   * Communication loop: tells one stakeholder (creator, faculty, partner or CIEL PK) that another
   * reviewer rejected the opportunity or sent it back for revision. FYI only — no action link.
   */
  async sendOpportunityStakeholderDecisionNotice(input: {
    to: string;
    recipientRole: 'creator' | 'faculty' | 'partner' | 'admin';
    projectTitle: string;
    publicCode?: string | null;
    decidedBy: 'faculty' | 'partner' | 'admin';
    action: 'rejected' | 'revision_requested';
    reason?: string | null;
    /** Where this recipient sees the updated status on cielpk.com (their own dashboard view). */
    openHref?: string | null;
  }) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const rejected = input.action === 'rejected';
    const who =
      input.decidedBy === 'faculty'
        ? 'The faculty supervisor'
        : input.decidedBy === 'partner'
          ? 'The partner organization'
          : 'CIEL PK';
    const openHref = (input.openHref || '').trim();
    const openLabel =
      input.recipientRole === 'creator' && !rejected
        ? 'Open My Opportunities › Action Required'
        : 'Open on CIEL PK';
    const openBlock = openHref
      ? `<p style="margin:24px 0 0 0;"><a href="${this.escHtmlPlain(openHref)}" style="display:inline-block;background-color:#0e7d74;color:#ffffff;padding:12px 24px;text-decoration:none;border-radius:8px;font-weight:700;font-size:14px;">${openLabel}</a></p>`
      : '';
    const title = (input.projectTitle || 'Opportunity').trim();
    const titleEsc = this.escHtmlPlain(title);
    const code = (input.publicCode || '').trim();
    const codeEsc = code ? ` (${this.escHtmlPlain(code)})` : '';
    const heading = rejected
      ? 'Opportunity rejected'
      : 'Status updated: revision requested';
    const what = rejected
      ? `${who} has <strong>permanently rejected</strong> the opportunity <strong>“${titleEsc}”</strong>${codeEsc}.`
      : `${who} has sent the opportunity <strong>“${titleEsc}”</strong>${codeEsc} <strong>back to the creator for revision</strong>.`;
    const status = rejected
      ? 'Status: <strong>Rejected</strong>. The opportunity is closed and can no longer be edited or approved.'
      : 'Status: <strong>Revision requested</strong>. The review continues after the creator updates and resubmits it.';
    const next =
      input.recipientRole === 'creator'
        ? rejected
          ? 'You can create a new opportunity from your dashboard if you wish to try again.'
          : 'Please open your dashboard, make the requested changes and save to resubmit.'
        : rejected
          ? 'This is for your information. No action is needed from you.'
          : 'This is for your information. You will be notified if your review is needed again.';
    const reasonText = (input.reason || '').trim();
    const reasonBlock = reasonText
      ? `<p style="margin:20px 0 0 0;font-size:14px;"><strong>Reason / feedback:</strong></p><p style="background:#f8fafc;border-left:4px solid #94a3b8;padding:12px 14px;margin:8px 0 0 0;color:#334155;font-size:14px;line-height:1.5;">${this.escHtmlPlain(reasonText).replace(/\r?\n/g, '<br>')}</p>`
      : '';
    const accent = rejected ? '#b42318' : '#b45309';
    const html = `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background-color:#f3f4f6;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#f3f4f6;padding:32px 16px;font-family:Arial,Helvetica,sans-serif;">
    <tr>
      <td align="center">
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:600px;background-color:#ffffff;border:1px solid #e0e0e0;border-top:4px solid ${accent};border-radius:10px;">
          <tr>
            <td style="padding:36px;color:#111827;">
              <p style="margin:0 0 8px 0;font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:#6b7280;font-weight:700;">CIEL PK · Opportunity update</p>
              <h1 style="margin:0 0 18px 0;font-size:22px;font-weight:700;line-height:1.3;color:${accent};">${heading}</h1>
              <p style="margin:0 0 12px 0;font-size:15px;line-height:1.6;">${what}</p>
              <p style="margin:0 0 12px 0;font-size:15px;line-height:1.6;">${status}</p>
              ${reasonBlock}
              <p style="margin:20px 0 0 0;font-size:14px;line-height:1.6;color:#374151;">${next}</p>
              ${openBlock}
              <p style="margin:24px 0 0 0;font-size:13px;color:#6b7280;">— <strong style="color:#111827;">CIEL PK</strong><br>Community Impact Education Lab Pakistan</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
    `;
    try {
      await this.sendMailReliable({
        from,
        to: input.to,
        subject: `${rejected ? 'Opportunity rejected' : 'Status update: revision requested'} — ${title}`,
        html,
      });
      this.logger.log(
        `Opportunity ${input.action} stakeholder notice sent to ${input.recipientRole} ${input.to}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed opportunity ${input.action} stakeholder notice to ${input.to}`,
        (error as Error).stack,
      );
    }
  }

  /**
   * "Complete your report ASAP": the automatic (nightly) or reviewer-triggered reminder to a
   * student whose Community Service report is not submitted yet.
   */
  async sendReportCompletionReminder(input: {
    to: string;
    studentName: string;
    projectTitle: string;
    publicCode?: string | null;
    reportStarted: boolean;
    progressPct: number;
    sectionsComplete: number;
    sectionsTotal: number;
    phase:
      | 'no_dates'
      | 'before_start'
      | 'in_progress'
      | 'reporting_window'
      | 'closed';
    endDate?: string | null;
    reportingCloseDate?: string | null;
    daysLeft?: number | null;
    reportPath: string;
    /** True when a reviewer pressed "Remind now" (wording says so). */
    manual?: boolean;
  }) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const first =
      (input.studentName || '').trim().split(/\s+/).filter(Boolean)[0] ||
      'there';
    const nameEsc = this.escHtmlPlain(first);
    const title = (
      input.projectTitle || 'your community service project'
    ).trim();
    const titleEsc = this.escHtmlPlain(title);
    const codeEsc = input.publicCode?.trim()
      ? ` (${this.escHtmlPlain(input.publicCode.trim())})`
      : '';
    const link = this.buildFrontendLink(input.reportPath, {});
    const afterEnd = input.phase === 'reporting_window';
    const daysLeft = input.daysLeft;
    const closeEsc = input.reportingCloseDate
      ? this.escHtmlPlain(input.reportingCloseDate)
      : '';
    const deadlineLine = afterEnd
      ? daysLeft != null
        ? `The project has ended and <strong>${daysLeft} day${daysLeft === 1 ? '' : 's'}</strong> remain in the reporting window${closeEsc ? ` (closes <strong>${closeEsc}</strong>)` : ''}. After that the report can no longer be submitted.`
        : 'The project has ended. Please submit your report as soon as possible.'
      : `Your project is under way${input.endDate ? ` (ends <strong>${this.escHtmlPlain(input.endDate)}</strong>)` : ''}. Keep logging hours and evidence as you go so the report is ready to submit when the project ends${closeEsc ? `; the reporting window closes on <strong>${closeEsc}</strong>` : ''}.`;
    const stateLine = input.reportStarted
      ? `Your report is <strong>${Math.round(input.progressPct)}% filled</strong> (${input.sectionsComplete} of ${input.sectionsTotal} sections complete).`
      : 'Your report has <strong>not been started</strong> yet.';
    const senderLine = input.manual
      ? 'A reviewer on your project asked CIEL PK to send you this reminder.'
      : 'This is an automatic reminder from CIEL PK.';
    const cta = input.reportStarted
      ? 'Continue my report →'
      : 'Start my report →';
    const accent = afterEnd ? '#b45309' : '#0f6e68';
    const html = `
      <div style="font-family: Arial, Helvetica, sans-serif; max-width: 640px; margin: 0 auto; padding: 0; color: #16313d; line-height: 1.55;">
        <div style="background: linear-gradient(125deg, #0d3b45 0%, ${accent} 70%); color: #fff; border-radius: 14px 14px 0 0; padding: 26px 28px 20px;">
          <p style="margin: 0 0 8px 0; font-size: 12px; letter-spacing: 0.12em; text-transform: uppercase; color: #e8d48a; font-weight: 700;">CIEL PK · Community Service</p>
          <h1 style="margin: 0; font-size: 22px; line-height: 1.3; font-weight: 800;">Complete your report ASAP</h1>
          <p style="margin: 10px 0 0 0; font-size: 14px; color: rgba(255,255,255,0.9);">${titleEsc}${codeEsc}</p>
        </div>
        <div style="border: 1px solid #d7e3e6; border-top: 0; border-radius: 0 0 14px 14px; padding: 24px 28px 26px; background: #ffffff;">
          <p style="margin: 0 0 14px 0;">Hi <strong>${nameEsc}</strong>,</p>
          <p style="margin: 0 0 12px 0; font-size: 15px;">${stateLine}</p>
          <p style="margin: 0 0 18px 0; font-size: 15px;">${deadlineLine}</p>
          <div style="background: #fffaf0; border: 1px solid #f0dfae; border-left: 4px solid #c9a227; border-radius: 12px; padding: 12px 16px; margin: 0 0 20px 0; font-size: 14px;">
            <strong>What to do now:</strong> open your report, add team members and sessions in Section 1, log every service hour, upload evidence, and press <strong>Submit Report</strong> before the reporting window closes.
          </div>
          <div style="text-align: center; margin: 8px 0 18px;">
            <a href="${link}" style="background-color: #174b43; color: #ffffff; padding: 13px 28px; text-decoration: none; border-radius: 8px; font-weight: 800; display: inline-block; font-size: 14px;">${cta}</a>
          </div>
          <p style="margin: 0 0 6px 0; font-size: 12.5px; color: #5d727a;">${senderLine} Your faculty, partner and CIEL PK can see live progress on your project.</p>
          <p style="margin: 14px 0 0 0; font-size: 13px; color: #6a7d84;">— <strong style="color: #16313d;">Team CIEL PK</strong><br>Community Impact Education Lab Pakistan</p>
        </div>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to: input.to,
        subject: `Complete your report ASAP — ${title}`,
        html,
      });
      this.logger.log(`Report completion reminder sent to ${input.to}`);
    } catch (error) {
      this.logger.error(
        `Failed report completion reminder to ${input.to}`,
        (error as Error).stack,
      );
      throw error;
    }
  }

  async sendStudentOpportunityStatusUpdate(
    to: string,
    projectTitle: string,
    subjectPrefix: string,
    title: string,
    message: string,
    reason?: string | null,
    options?: {
      /** Deep link to the exact place on cielpk.com where the student acts (e.g. My Opportunities › Action Required). */
      actionHref?: string;
      actionLabel?: string;
      actionHint?: string;
    },
  ) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const titleEsc = this.escHtmlPlain(projectTitle);
    const messageEsc = this.escHtmlPlain(message);
    const headingEsc = this.escHtmlPlain(title);
    const actionHref = (options?.actionHref || '').trim();
    const actionBlock = actionHref
      ? `<p style="margin:28px 0 0 0;"><a href="${this.escHtmlPlain(actionHref)}" style="display:inline-block;background-color:#0e7d74;color:#ffffff;padding:13px 26px;text-decoration:none;border-radius:8px;font-weight:700;font-size:15px;">${this.escHtmlPlain(
          options?.actionLabel || 'Open on CIEL PK',
        )}</a></p>${
          options?.actionHint
            ? `<p style="margin:10px 0 0 0;font-size:13px;color:#64748b;line-height:1.5;">${this.escHtmlPlain(options.actionHint)}</p>`
            : ''
        }<p style="margin:14px 0 0 0;font-size:12px;color:#94a3b8;word-break:break-all;">If the button does not open, copy this link: ${this.escHtmlPlain(actionHref)}</p>`
      : '';
    const reasonBlock =
      reason && reason.trim()
        ? `<p style="margin:24px 0 0 0;font-size:14px;"><strong>Reason / feedback:</strong></p><p style="background:#f8fafc;border-left:4px solid #94a3b8;padding:12px 14px;margin:8px 0 0 0;color:#334155;font-size:14px;line-height:1.5;">${this.escHtmlPlain(
            reason.trim(),
          )}</p>`
        : '';
    const html = `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background-color:#f3f4f6;-webkit-text-size-adjust:100%;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#f3f4f6;padding:32px 16px;font-family:Arial,Helvetica,sans-serif;">
    <tr>
      <td align="center">
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:600px;background-color:#ffffff;border:1px solid #e0e0e0;border-radius:10px;">
          <tr>
            <td style="padding:40px;color:#111827;">
              <h1 style="margin:0 0 20px 0;font-size:24px;font-weight:700;line-height:1.3;color:#000000;">${headingEsc}</h1>
              <p style="margin:0 0 18px 0;font-size:17px;font-weight:700;line-height:1.35;color:#000000;">${titleEsc}</p>
              <p style="margin:0;font-size:15px;font-weight:400;line-height:1.6;color:#111827;">${messageEsc}</p>
              ${reasonBlock}
              ${actionBlock}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
    `;

    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `${subjectPrefix}: ${projectTitle}`,
        html,
      });
      this.logger.log(`Student opportunity status email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send student opportunity status email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  /** Sent when CIEL admin approves an opportunity. Goes to the creator so they can open their report. */
  /**
   * Approval email for a student-created opportunity: the CIEL PK Team Lead brief
   * (team members, review, resources, partnerships, evidence). Values arrive HTML-escaped.
   */
  private studentOpportunityApprovedHtml(v: {
    titleEsc: string;
    codeEsc: string;
    partnerEsc: string;
    hoursEsc: string;
    periodEsc: string;
    startLink: string;
    hubLink: string;
    instructionsHtml: string;
  }): string {
    const h2 =
      'margin: 22px 0 8px 0; font-size: 15px; font-weight: 800; color: #0f5f59;';
    const p = 'margin: 0 0 12px 0; font-size: 14px;';
    const li = 'margin: 0 0 8px 0; font-size: 14px;';
    const note =
      'margin: 0 0 12px 0; font-size: 14px; background: #fff7ed; border-left: 4px solid #d97706; border-radius: 8px; padding: 10px 12px;';
    return `
      <div style="font-family: Arial, Helvetica, sans-serif; max-width: 640px; margin: 0 auto; padding: 0; color: #16313d; line-height: 1.55;">
        <div style="background: linear-gradient(125deg, #0d3b45 0%, #0f6e68 70%); color: #fff; border-radius: 14px 14px 0 0; padding: 28px 28px 22px;">
          <p style="margin: 0 0 8px 0; font-size: 12px; letter-spacing: 0.12em; text-transform: uppercase; color: #e8d48a; font-weight: 700;">CIEL PK · Community Service</p>
          <h1 style="margin: 0; font-size: 22px; line-height: 1.3; font-weight: 800;">Congratulations! Your opportunity is approved 🎉</h1>
          <p style="margin: 10px 0 0 0; font-size: 14px; color: rgba(255,255,255,0.9);">You are now officially the Team Lead.</p>
        </div>
        <div style="border: 1px solid #d7e3e6; border-top: 0; border-radius: 0 0 14px 14px; padding: 26px 28px 28px; background: #ffffff;">
          <p style="${p}">Dear Student,</p>
          <p style="${p}">Congratulations! Your community service opportunity <strong>“${v.titleEsc}”</strong>${v.codeEsc ? ` (<strong>${v.codeEsc}</strong>)` : ''} has been approved on CIEL PK, and you are now officially the <strong>Team Lead</strong>.</p>
          <p style="${p}">Before beginning your activities, please follow these important instructions:</p>

          <h2 style="${h2}">1. Team Members – Section 1</h2>
          <p style="${p}">Start your report and add your team members. You may add or remove members before final report submission. Once submitted, changes will not be permitted.</p>

          <h2 style="${h2}">2. Review Your Report Before Starting</h2>
          <p style="${p}">Carefully review all report sections to understand the expected activities, outcomes, attendance, resources, partnerships and supporting evidence.</p>

          <h2 style="${h2}">3. Resources – Section 5</h2>
          <p style="${p}">Record every resource used, whether self-funded, donated or sponsored, including cash, educational materials, medical supplies, equipment and other contributions.</p>
          <p style="${p}"><em>Example:</em> 50 notebooks × PKR 100 = PKR 5,000.</p>
          <p style="${p}">For every contribution, provide the contributor's name, email, mobile number with country code, quantity, unit and supporting evidence.</p>
          <p style="${p}"><strong>Evidence and Accountability:</strong> Every contribution must have a clear, verifiable trail showing where the resource came from, how it was utilized and who ultimately received it.</p>
          <p style="${p}">For example:</p>
          <ul style="margin: 0 0 12px 0; padding-left: 20px;">
            <li style="${li}"><strong>Cash donation:</strong> If a family member contributes PKR 10,000, upload a bank transfer receipt or other payment proof, along with evidence showing how the funds were spent on the community activity.</li>
            <li style="${li}"><strong>Books or supplies:</strong> If 50 books are donated, provide purchase receipts (where available), photographs of the books and evidence of their delivery to the beneficiaries.</li>
          </ul>
          <p style="${note}"><strong>Important:</strong> Simply claiming a donation or contribution without receipts, delivery records or other credible evidence will weaken your claim and may affect report approval.</p>
          <p style="${p}">External contributors will be linked to your project on CIEL PK. Following report approval, they will receive an appreciation email and contribution certificate, and their contributions will be reflected in their CIEL PK accounts.</p>

          <h2 style="${h2}">4. Partnerships – Section 6</h2>
          <p style="${p}">Every organization or location hosting or supporting your activity must be registered as a partner.</p>
          <p style="${p}"><em>Example:</em> If you conduct awareness sessions in 10 schools, all 10 schools must be listed as partners.</p>
          <p style="${p}">Provide each partner's organization profile, representative's name, email, mobile number with country code and contribution (hosting, facilities, materials, sponsorship, etc.).</p>
          <p style="${note}"><strong>Important:</strong> Activities claimed without identifiable partners and verifiable supporting evidence may result in report rejection.</p>

          <p style="margin: 20px 0 22px 0; font-size: 14px; color: #0f6e62;"><strong>Remember: Every activity, resource and partnership must be properly documented. Strong evidence creates credible community impact!</strong></p>
${v.instructionsHtml}
          <div style="background: #f3faf7; border: 1px solid #d3ebe3; border-radius: 12px; padding: 14px 16px; margin: 0 0 22px 0;">
            <p style="margin: 0 0 8px 0; font-size: 11px; font-weight: 800; letter-spacing: 0.06em; text-transform: uppercase; color: #1f7a61;">Opportunity details</p>
            <p style="margin: 0 0 4px 0; font-size: 14px;"><strong>Title:</strong> ${v.titleEsc}</p>
            ${v.codeEsc ? `<p style="margin: 0 0 4px 0; font-size: 14px;"><strong>ID:</strong> ${v.codeEsc}</p>` : ''}
            <p style="margin: 0 0 4px 0; font-size: 14px;"><strong>Partner:</strong> ${v.partnerEsc}</p>
            <p style="margin: 0 0 4px 0; font-size: 14px;"><strong>Required hours:</strong> ${v.hoursEsc}</p>
            <p style="margin: 0; font-size: 14px;"><strong>Project period:</strong> ${v.periodEsc}</p>
          </div>

          <div style="text-align: center; margin: 8px 0 10px;">
            <a href="${v.startLink}" style="background-color: #174b43; color: #ffffff; padding: 13px 28px; text-decoration: none; border-radius: 8px; font-weight: 800; display: inline-block; font-size: 14px;">Start Report →</a>
          </div>
          <p style="text-align: center; margin: 0 0 22px 0; font-size: 12.5px; color: #5d727a;">Or open <a href="${v.hubLink}" style="color: #0e7d74; font-weight: 700;">Approved / Live</a> in Create Opportunity.</p>

          <p style="margin: 0; font-size: 14px; color: #16313d;">Best regards,<br><strong>Team CIEL PK</strong><br>Community Impact Education Lab Pakistan<br><a href="https://www.cielpk.com" style="color: #0e7d74;">www.cielpk.com</a></p>
        </div>
      </div>
    `;
  }

  async sendOpportunityLiveStartReportEmail(input: {
    to: string;
    creatorName: string;
    projectTitle: string;
    partnerName: string;
    requiredHours: string;
    projectPeriod: string;
    reportPath: string;
    publicCode?: string;
    isStudentCreator?: boolean;
    /** Private team (opportunities.team_mode): nobody applies, the creator adds members in the report. */
    isPrivateTeam?: boolean;
    /** Optional note the CIEL PK admin wrote when approving (plain text). */
    adminInstructions?: string | null;
  }) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const first =
      (input.creatorName || '').trim().split(/\s+/).filter(Boolean)[0] ||
      'there';
    const instructionsText = (input.adminInstructions || '').trim();
    const instructionsHtml = instructionsText
      ? `
          <div style="background: #fffaf0; border: 1px solid #f0dfae; border-left: 4px solid #c9a227; border-radius: 12px; padding: 14px 16px; margin: 0 0 22px 0;">
            <p style="margin: 0 0 8px 0; font-size: 11px; font-weight: 800; letter-spacing: 0.06em; text-transform: uppercase; color: #8a6d12;">Instructions from CIEL PK</p>
            <p style="margin: 0; font-size: 14px; color: #16313d;">${this.escHtmlPlain(instructionsText).replace(/\r?\n/g, '<br>')}</p>
          </div>`
      : '';
    const nameEsc = this.escHtmlPlain(first);
    const titleEsc = this.escHtmlPlain(
      input.projectTitle || 'your opportunity',
    );
    const partnerEsc = this.escHtmlPlain(input.partnerName || '—');
    const hoursEsc = this.escHtmlPlain(input.requiredHours || '—');
    const periodEsc = this.escHtmlPlain(input.projectPeriod || '—');
    const codeEsc = input.publicCode?.trim()
      ? this.escHtmlPlain(input.publicCode.trim())
      : '';
    const startLink = this.buildFrontendLink(input.reportPath, {});
    const hubLink = this.buildFrontendLink(
      '/dashboard/student/paths/community-service',
      { view: 'create', filter: 'history' },
    );
    const student = input.isStudentCreator !== false;

    const html = student
      ? this.studentOpportunityApprovedHtml({
          titleEsc,
          codeEsc,
          partnerEsc,
          hoursEsc,
          periodEsc,
          startLink,
          hubLink,
          instructionsHtml,
        })
      : `
      <div style="font-family: Arial, Helvetica, sans-serif; max-width: 640px; margin: 0 auto; padding: 0; color: #16313d; line-height: 1.55;">
        <div style="background: linear-gradient(125deg, #0d3b45 0%, #0f6e68 70%); color: #fff; border-radius: 14px 14px 0 0; padding: 28px 28px 22px;">
          <p style="margin: 0 0 8px 0; font-size: 12px; letter-spacing: 0.12em; text-transform: uppercase; color: #e8d48a; font-weight: 700;">CIEL PK · Community Service</p>
          <h1 style="margin: 0; font-size: 22px; line-height: 1.3; font-weight: 800;">Your opportunity is approved 🎉</h1>
          <p style="margin: 10px 0 0 0; font-size: 14px; color: rgba(255,255,255,0.9);">You can start your impact report now.</p>
        </div>
        <div style="border: 1px solid #d7e3e6; border-top: 0; border-radius: 0 0 14px 14px; padding: 26px 28px 28px; background: #ffffff;">
          <p style="margin: 0 0 14px 0;">Hi <strong>${nameEsc}</strong>,</p>
          <p style="margin: 0 0 14px 0;">Great news — CIEL PK has <strong>approved</strong> your community service opportunity <strong>“${titleEsc}”</strong>${codeEsc ? ` (<strong>${codeEsc}</strong>)` : ''}. It is now <strong>LIVE</strong> on the platform.</p>
          <p style="margin: 0 0 18px 0;">${
            student
              ? 'As the student who created this opportunity, you can <strong>start your report</strong> right away — log service hours, add evidence, and submit for verification.'
              : 'Your listing is live. Students can discover and apply, and you can follow progress from your Community Service dashboard.'
          }</p>${
            input.isPrivateTeam
              ? '<p style="margin: 0 0 18px 0;"><strong>This is a private team:</strong> nobody applies. Start your report and add your members in Section 1 (up to the seats you reserved, including you).</p>'
              : student
                ? '<p style="margin: 0 0 18px 0;">Click <strong>Start Report</strong> and add your team members in <strong>Section 1</strong>, if any. You can add or remove team members later.</p>'
                : ''
          }
${instructionsHtml}
          <div style="background: #f3faf7; border: 1px solid #d3ebe3; border-radius: 12px; padding: 14px 16px; margin: 0 0 22px 0;">
            <p style="margin: 0 0 8px 0; font-size: 11px; font-weight: 800; letter-spacing: 0.06em; text-transform: uppercase; color: #1f7a61;">Opportunity details</p>
            <p style="margin: 0 0 4px 0; font-size: 14px;"><strong>Title:</strong> ${titleEsc}</p>
            ${codeEsc ? `<p style="margin: 0 0 4px 0; font-size: 14px;"><strong>ID:</strong> ${codeEsc}</p>` : ''}
            <p style="margin: 0 0 4px 0; font-size: 14px;"><strong>Partner:</strong> ${partnerEsc}</p>
            <p style="margin: 0 0 4px 0; font-size: 14px;"><strong>Required hours:</strong> ${hoursEsc}</p>
            <p style="margin: 0; font-size: 14px;"><strong>Project period:</strong> ${periodEsc}</p>
          </div>

          <div style="text-align: center; margin: 8px 0 10px;">
            <a href="${startLink}" style="background-color: #174b43; color: #ffffff; padding: 13px 28px; text-decoration: none; border-radius: 8px; font-weight: 800; display: inline-block; font-size: 14px;">Start Report →</a>
          </div>
          ${
            student
              ? `<p style="text-align: center; margin: 0 0 18px 0; font-size: 12.5px; color: #5d727a;">Or open <a href="${hubLink}" style="color: #0e7d74; font-weight: 700;">Approved / Live</a> in Create Opportunity.</p>`
              : ''
          }

          <p style="margin: 0 0 10px 0; font-size: 14px;"><strong>Tip:</strong> You do not need to wait until the project ends. Update your report as you go — keep dates, hours, and evidence organized.</p>
          <p style="margin: 0 0 18px 0; font-size: 14px; color: #0f6e62;"><strong>Create impact. Document it. Get it verified.</strong></p>${
            student
              ? '<p style="margin: 0 0 18px 0; font-size: 14px;">Good luck with your community impact journey!</p>'
              : ''
          }
          <p style="margin: 0; font-size: 13px; color: #6a7d84;">— <strong style="color: #16313d;">CIEL PK</strong><br>Community Impact Education Lab Pakistan</p>
        </div>
      </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to: input.to,
        subject: `Approved — Start your report: ${input.projectTitle || 'Your opportunity'}`,
        html,
      });
      this.logger.log(
        `Opportunity live start-report email sent to ${input.to}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to send opportunity live start-report email to ${input.to}`,
        (error as Error).stack,
      );
      throw error;
    }
  }

  async sendAdminOpportunityReviewNeeded(
    projectTitle: string,
    opportunityId: string,
    stageLabel: string,
    publicCode?: string,
  ) {
    const recipients = this.getAdminReviewRecipientList();

    if (!recipients.length) {
      this.logger.warn(
        `Skipped admin review email for ${opportunityId}; no ADMIN_REVIEW_EMAILS configured.`,
      );
      return;
    }

    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const adminLink = this.buildFrontendLink('/dashboard/admin/opportunities', {
      opportunity: opportunityId,
      tab: 'pending',
    });
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Opportunity ready for platform admin review</h2>
        <p><strong>${this.escHtmlPlain(projectTitle)}</strong>${publicCode?.trim() ? ` (<strong>${this.escHtmlPlain(publicCode.trim())}</strong>)` : ''} has cleared the previous verification step (<em>${this.escHtmlPlain(stageLabel)}</em>) and is now waiting in the CIEL PK admin queue.</p>
        <p>Please sign in, open the pending list, and assign <strong>Final decision</strong> (Approve, Return for edits, or Decline) according to policy.</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${adminLink}" style="background-color: #2563eb; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Open admin queue</a>
        </div>
        <p style="margin-top:24px;font-size:13px;color:#64748b;">— CIEL PK automated notice</p>
      </div>
    `;

    try {
      await this.sendMailReliable({
        from,
        to: recipients.join(', '),
        subject: `CIEL PK — admin review needed: ${projectTitle}`,
        html,
      });
      this.logger.log(
        `Admin review email sent for opportunity ${opportunityId}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to send admin review email for ${opportunityId}`,
        (error as Error).stack,
      );
    }
  }

  async sendOtpEmail(to: string, otp: string): Promise<void> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const esc = (s: string) =>
      String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const brand = '#4CAF50';
    const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Your CIEL verification code</title>
</head>
<body style="margin:0;padding:0;background-color:#f0f2f5;-webkit-text-size-adjust:100%;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#f0f2f5;padding:40px 16px;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <tr>
      <td align="center">
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:560px;background-color:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb;box-shadow:0 4px 24px rgba(15,23,42,0.06);">
          <tr>
            <td style="height:4px;background-color:${brand};background-image:linear-gradient(90deg,${brand},#2e7d32);line-height:4px;font-size:0;">&nbsp;</td>
          </tr>
          <tr>
            <td style="padding:28px 32px 8px 32px;">
              <p style="margin:0 0 4px 0;font-size:13px;font-weight:600;letter-spacing:0.12em;color:${brand};text-transform:uppercase;">CIEL</p>
              <p style="margin:0;font-size:12px;color:#6b7280;">Community Impact Education Lab</p>
            </td>
          </tr>
          <tr>
            <td style="padding:8px 32px 24px 32px;">
              <h1 style="margin:0 0 12px 0;font-size:22px;font-weight:600;color:#111827;line-height:1.3;">Verify your email</h1>
              <p style="margin:0 0 24px 0;font-size:15px;line-height:1.6;color:#4b5563;">Use the verification code below to complete your CIEL account setup. For your security, do not share this code with anyone.</p>
              <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;">
                <tr>
                  <td align="center" style="padding:24px 20px;">
                    <p style="margin:0 0 8px 0;font-size:12px;font-weight:600;letter-spacing:0.08em;color:#166534;text-transform:uppercase;">Your code</p>
                    <p style="margin:0;font-family:'Courier New',Consolas,monospace;font-size:32px;font-weight:700;letter-spacing:10px;color:#14532d;line-height:1.2;">${esc(otp)}</p>
                  </td>
                </tr>
              </table>
              <p style="margin:20px 0 0 0;font-size:14px;line-height:1.5;color:#6b7280;">
                <span style="color:#374151;font-weight:500;">Expires in 5 minutes.</span> If the code stops working, request a new one from the sign-up page.
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:0 32px 28px 32px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #f3f4f6;">
                <tr>
                  <td style="padding-top:20px;">
                    <p style="margin:0 0 8px 0;font-size:12px;line-height:1.5;color:#9ca3af;">Didn&rsquo;t request this email? You can safely ignore it. Your account will not be changed.</p>
                    <p style="margin:0;font-size:12px;color:#9ca3af;">Questions? <a href="mailto:support@cielpk.com" style="color:${brand};text-decoration:none;font-weight:500;">support@cielpk.com</a></p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
        <p style="margin:24px 0 0 0;font-size:11px;color:#9ca3af;text-align:center;max-width:560px;">This is an automated message from CIEL PK. Please do not reply to this email.</p>
      </td>
    </tr>
  </table>
</body>
</html>
    `;
    const text = `CIEL — Verify your email\n\nYour verification code: ${otp}\n\nThis code expires in 5 minutes.\n\nIf you didn't request this, you can ignore this email.\nSupport: support@cielpk.com`;
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: 'Your CIEL Verification Code',
        text,
        html,
      });
      this.logger.log(`OTP email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send OTP email to ${to}`,
        (error as Error).stack,
      );
      throw error;
    }
  }

  async sendAttendancePendingReview(
    to: string,
    reviewerName: string,
    reviewerType: 'faculty' | 'partner',
    studentLabel: string,
    projectTitle: string,
    opportunityId: string,
  ) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const dashboardPath =
      reviewerType === 'faculty' ? '/dashboard/faculty' : '/dashboard/partner';
    const link = this.buildFrontendLink(dashboardPath, {
      opportunity: opportunityId,
      tab: 'attendance',
    });
    const titleEsc = this.escHtmlPlain(projectTitle);
    const reviewerLabel =
      reviewerType === 'faculty' ? 'faculty reviewer' : 'partner reviewer';
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Attendance log needs your review</h2>
        <p>Hello ${this.escHtmlPlain(reviewerName)},</p>
        <p><strong>${this.escHtmlPlain(studentLabel)}</strong> logged hours against <strong>${titleEsc}</strong> on CIEL PK.</p>
        <p>As the ${this.escHtmlPlain(reviewerLabel)} for this project, please sign in to confirm or return the entry so volunteer time stays accurate and auditable.</p>
        <div style="text-align: center; margin: 28px 0;">
          <a href="${link}" style="background-color: #16a34a; color: #ffffff; padding: 12px 28px; text-decoration: none; border-radius: 6px; font-weight: bold;">Review attendance</a>
        </div>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `CIEL PK — attendance review: ${projectTitle}`,
        html,
      });
      this.logger.log(
        `${reviewerType} attendance pending email sent to ${to} for opportunity ${opportunityId}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed ${reviewerType} attendance pending email`,
        (error as Error).stack,
      );
    }
  }

  async sendAttendancePendingPartnerReview(
    to: string,
    partnerName: string,
    studentLabel: string,
    projectTitle: string,
    opportunityId: string,
  ) {
    return this.sendAttendancePendingReview(
      to,
      partnerName,
      'partner',
      studentLabel,
      projectTitle,
      opportunityId,
    );
  }

  async sendAttendanceVerificationRequestNotice(
    to: string,
    reviewerType: 'faculty' | 'partner',
    projectTitle: string,
    opportunityId: string,
  ) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const dashboardPath =
      reviewerType === 'faculty' ? '/dashboard/faculty' : '/dashboard/partner';
    const link = this.buildFrontendLink(dashboardPath, {
      opportunity: opportunityId,
      tab: 'attendance',
    });
    const titleEsc = this.escHtmlPlain(projectTitle);
    const reviewerLabel =
      reviewerType === 'faculty' ? 'faculty reviewer' : 'partner reviewer';
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">A participant requested attendance verification</h2>
        <p>Someone marked hours for <strong>${titleEsc}</strong> and selected you as the <strong>${this.escHtmlPlain(reviewerLabel)}</strong> on CIEL PK.</p>
        <p>Please review the submission promptly so the student&rsquo;s verified record stays up to date.</p>
        <div style="text-align: center; margin: 28px 0;">
          <a href="${link}" style="background-color: #16a34a; color: #ffffff; padding: 12px 28px; text-decoration: none; border-radius: 6px; font-weight: bold;">Review attendance</a>
        </div>
      </div>
    `;
    await this.sendMailReliable({
      from,
      to,
      subject: `CIEL PK — attendance verification requested: ${projectTitle}`,
      html,
    });
    this.logger.log(
      `Attendance verification request email sent to ${to} for opportunity ${opportunityId}`,
    );
  }

  async sendAttendanceDecisionNoticeToStudent(
    to: string,
    decision: 'approved' | 'rejected',
    projectTitle: string,
    opportunityId: string,
    reason?: string | null,
  ) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const link = this.buildFrontendLink('/dashboard/student/report', {
      project: opportunityId,
    });
    const titleEsc = this.escHtmlPlain(projectTitle);
    const approved = decision === 'approved';
    const reasonHtml =
      !approved && reason
        ? `<p><strong>Reason:</strong> ${this.escHtmlPlain(reason)}</p>`
        : '';
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Attendance session ${approved ? 'approved' : 'rejected'}</h2>
        <p>A reviewer has <strong>${approved ? 'approved' : 'rejected'}</strong> an attendance session for <strong>${titleEsc}</strong>.</p>
        ${reasonHtml}
        <div style="text-align: center; margin: 28px 0;">
          <a href="${link}" style="background-color: ${approved ? '#16a34a' : '#dc2626'}; color: #ffffff; padding: 12px 28px; text-decoration: none; border-radius: 6px; font-weight: bold;">Open your report</a>
        </div>
      </div>
    `;
    await this.sendMailReliable({
      from,
      to,
      subject: `CIEL PK — attendance ${decision}: ${projectTitle}`,
      html,
    });
    this.logger.log(
      `Attendance ${decision} notice sent to student ${to} for opportunity ${opportunityId}`,
    );
  }

  async sendAttendancePendingAdminReview(
    projectTitle: string,
    opportunityId: string,
    logId: string,
    studentLabel: string,
  ) {
    const recipients = this.getAdminReviewRecipientList();
    if (!recipients.length) {
      this.logger.warn(
        `Skipped admin attendance email for log ${logId}; no admin recipients configured.`,
      );
      return;
    }
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const adminLink = this.buildFrontendLink('/dashboard/admin', {
      opportunity: opportunityId,
      attendanceLog: logId,
    });
    const titleEsc = this.escHtmlPlain(projectTitle);
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Attendance awaiting CIEL admin review</h2>
        <p><strong>${this.escHtmlPlain(studentLabel)}</strong> submitted hours on <strong>${titleEsc}</strong>. Because of how this project is hosted, the entry is routed to the <strong>platform administrator queue</strong> after faculty or internal checks.</p>
        <p>Sign in to review supporting notes and approve or decline the log.</p>
        <div style="text-align: center; margin: 28px 0;">
          <a href="${adminLink}" style="background-color: #2563eb; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Open admin dashboard</a>
        </div>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to: recipients.join(', '),
        subject: `CIEL PK — admin attendance queue: ${projectTitle}`,
        html,
      });
      this.logger.log(`Admin attendance pending email for log ${logId}`);
    } catch (error) {
      this.logger.error(
        `Failed admin attendance pending email for log ${logId}`,
        (error as Error).stack,
      );
    }
  }

  /** Super Admin + configured review inboxes — used on submit and after publish. */
  getAdminReviewEmails(): string[] {
    return this.getAdminReviewRecipientList();
  }

  private getAdminReviewRecipientList(): string[] {
    const primaryAdmin = 'admin@cielpk.com';
    const recipientsRaw =
      this.configService.get<string>('ADMIN_REVIEW_EMAILS') ||
      this.configService.get<string>('ADMIN_EMAILS') ||
      'support@cielpk.com';
    const fromConfig = recipientsRaw
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);
    const rest = fromConfig.filter((e) => e !== primaryAdmin);
    return [primaryAdmin, ...rest];
  }

  /**
   * Student (team lead) submitted an impact report: tells the faculty supervisor it is waiting for
   * their review, with the link to their review page. Throws on failure so the caller can log it.
   */
  async sendFacultyReportSubmittedForReview(input: {
    to: string;
    facultyName?: string | null;
    studentName: string;
    projectTitle: string;
    publicCode?: string | null;
    reportId: string;
    resubmitted?: boolean;
  }) {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    // Faculty review is read-only and the package stays locked until CIEL PK Admin accepts the
    // report, so the link lands on the status list ("Waiting for CIEL PK"), not the locked package.
    const reviewHref = this.buildFrontendLink('/dashboard/faculty/reports', {
      tab: 'waiting',
      report: input.reportId,
    });
    const dear = this.escHtmlPlain(
      (await this.facultyGreetingName(input.to, input.facultyName)) ||
        'Faculty Member',
    );
    const titleEsc = this.escHtmlPlain(input.projectTitle);
    const codeEsc = input.publicCode?.trim()
      ? ` (${this.escHtmlPlain(input.publicCode.trim())})`
      : '';
    const studentEsc = this.escHtmlPlain(input.studentName || 'The student');
    const verb = input.resubmitted ? 'resubmitted' : 'submitted';
    const html = `
      <div style="font-family: Arial, Helvetica, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 10px; color: #1f2937; line-height: 1.55;">
        <p style="margin: 0 0 16px 0;">Dear ${dear},</p>
        <p style="margin: 0 0 16px 0;"><strong>${studentEsc}</strong> has ${verb} the Community Service impact report for <strong>${titleEsc}</strong>${codeEsc} on CIEL PK. You are named as the faculty supervisor.</p>
        <p style="margin: 0 0 16px 0;">CIEL PK Admin reviews the report. Once Admin accepts it, the approved package (flashcard, detailed report and permitted evidence) opens in your Reports, and you will be notified. Until then the report shows as a status row only.</p>
        <div style="text-align: center; margin: 28px 0;">
          <a href="${reviewHref}" style="background-color: #0e7d74; color: #ffffff; padding: 12px 28px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">View report status</a>
        </div>
        <p style="font-size: 13px; color: #475569; margin: 0 0 16px 0;">Sign in with your faculty account. The link opens this report inside your dashboard.</p>
        <p style="margin: 20px 0 0 0;">Best regards,<br><strong>CIEL PK Team</strong></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to: input.to,
        subject: `${input.resubmitted ? 'Report resubmitted' : 'Report submitted'}: ${input.projectTitle}`,
        html,
      });
      this.logger.log(`Faculty report-submitted email sent to ${input.to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send faculty report-submitted email to ${input.to}`,
        (error as Error).stack,
      );
      throw error;
    }
  }

  /** Student submitted an impact report (admin queue). */
  async sendAdminStudentReportSubmitted(
    projectTitle: string,
    opportunityId: string,
    reportId: string,
    studentName: string,
    packageLinks?: {
      reviewHref?: string;
      analyserHref?: string;
      flashHref?: string;
      detailedHref?: string;
      evidenceCount?: number;
    },
  ) {
    const recipients = this.getAdminReviewRecipientList();
    if (!recipients.length) {
      this.logger.warn(
        `Skipped admin student-report email for ${reportId}; no admin recipients configured.`,
      );
      return;
    }
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const adminLink = this.buildFrontendLink('/dashboard/admin', {
      opportunity: opportunityId || undefined,
      studentReport: reportId,
    });
    const titleEsc = this.escHtmlPlain(projectTitle);
    const studentEsc = this.escHtmlPlain(
      studentName?.trim() ? studentName.trim() : 'Student',
    );
    const reviewHref =
      packageLinks?.reviewHref ||
      this.buildFrontendLink(`/dashboard/admin/reports/verify/${reportId}`, {
        package: '1',
      });
    const analyserHref =
      packageLinks?.analyserHref ||
      this.buildFrontendLink(`/dashboard/admin/reports/verify/${reportId}`, {
        view: 'cii-v4-5',
      });
    const evidenceLine =
      typeof packageLinks?.evidenceCount === 'number'
        ? `<p>Evidence files in this package: <strong>${packageLinks.evidenceCount}</strong> — open each thumbnail to view the file, not a raw link.</p>`
        : '';
    const docLinks = [
      packageLinks?.flashHref
        ? `<li><a href="${packageLinks.flashHref}">1. Impact flashcard</a></li>`
        : '',
      packageLinks?.detailedHref
        ? `<li><a href="${packageLinks.detailedHref}">2. Detailed report</a></li>`
        : '',
      `<li><a href="${reviewHref}">3. Evidence gallery</a></li>`,
    ]
      .filter(Boolean)
      .join('');
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Student impact report submitted</h2>
        <p><strong>${studentEsc}</strong> uploaded an impact report for <strong>${titleEsc}</strong>.</p>
        <p>Three documents from the student's Impact Package are ready for Super Admin review:</p>
        <ol style="padding-left: 20px; line-height: 1.7;">${docLinks}</ol>
        ${evidenceLine}
        <p>This is the same bundle the student submitted. Run the AI analyser, then publish. After approval, faculty, the student and the university receive this package plus the analysis report. Partner / NGO receive the same package without the analysis report.</p>
        <div style="text-align: center; margin: 28px 0;">
          <a href="${reviewHref}" style="background-color: #0e7d74; color: white; padding: 12px 22px; text-decoration: none; border-radius: 5px; font-weight: bold; margin-right: 8px;">Open review package</a>
          <a href="${analyserHref}" style="background-color: #2563eb; color: white; padding: 12px 22px; text-decoration: none; border-radius: 5px; font-weight: bold;">Run AI analyser</a>
        </div>
        <p style="font-size:12px;color:#64748b;text-align:center;"><a href="${adminLink}">Admin dashboard</a></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to: recipients.join(', '),
        subject: `CIEL PK — student report submitted: ${projectTitle}`,
        html,
      });
      this.logger.log(
        `Admin student-report submitted email for report ${reportId}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed admin student-report submitted email for ${reportId}`,
        (error as Error).stack,
      );
    }
  }

  /** Regular Community Service report is waiting on Faculty review. Does not change status. */
  async sendAdminStudentMayStartReport(
    projectTitle: string,
    opportunityId: string,
    studentName: string,
  ) {
    const recipients = this.getAdminReviewRecipientList();
    if (!recipients.length) {
      this.logger.warn(
        `Skipped admin start-report notice for ${opportunityId}; no admin recipients configured.`,
      );
      return;
    }
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const adminLink = this.buildFrontendLink('/dashboard/admin/opportunities', {
      opportunity: opportunityId,
    });
    const titleEsc = this.escHtmlPlain(projectTitle);
    const studentEsc = this.escHtmlPlain(
      studentName?.trim() ? studentName.trim() : 'Student',
    );
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Student cleared to begin reporting</h2>
        <p><strong>${studentEsc}</strong>&rsquo;s opportunity <strong>${titleEsc}</strong> is fully approved and visible on CIEL PK. The student has been notified to open the reporting workflow.</p>
        <p>No further action is required unless you are monitoring this programme centrally.</p>
        <div style="text-align: center; margin: 28px 0;">
          <a href="${adminLink}" style="background-color: #2563eb; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Open admin opportunities</a>
        </div>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to: recipients.join(', '),
        subject: `CIEL PK — student may start report: ${projectTitle}`,
        html,
      });
      this.logger.log(
        `Admin start-report notice sent for opportunity ${opportunityId}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed admin start-report notice for ${opportunityId}`,
        (error as Error).stack,
      );
    }
  }

  /** Public contact form: delivers inquiry to support@cielpk.com */
  async sendContactInquiry(
    name: string,
    email: string,
    subject: string,
    message: string,
  ): Promise<void> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const to = 'support@cielpk.com';
    const esc = (s: string) =>
      String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">New message from cielpk.com</h2>
        <p>The public contact form received the following submission:</p>
        <p><strong>Name:</strong> ${esc(name)}</p>
        <p><strong>Email:</strong> ${esc(email)}</p>
        <p><strong>Subject:</strong> ${esc(subject)}</p>
        <p><strong>Message:</strong></p>
        <p style="white-space: pre-wrap; color: #444; line-height: 1.5;">${esc(message)}</p>
        <p style="margin-top:20px;font-size:12px;color:#94a3b8;">Reply directly to this email to respond to the visitor (Reply-To is set to their address).</p>
      </div>
    `;
    const text = `Name: ${name}\nEmail: ${email}\nSubject: ${subject}\n\n${message}`;
    try {
      await this.sendMailReliable({
        from,
        to,
        replyTo: email,
        subject: `[CIEL Contact] ${String(subject).slice(0, 150)}`,
        text,
        html,
      });
      this.logger.log(`Contact inquiry sent to ${to} from ${email}`);
    } catch (error) {
      this.logger.error(
        `Failed to send contact inquiry from ${email}`,
        (error as Error).stack,
      );
      throw error;
    }
  }

  async sendCourseworkSubmittedForReview(
    to: string,
    studentName: string,
    projectTitle: string,
    facultyName?: string,
  ): Promise<void> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const reviewLink = this.buildFrontendLink(
      '/dashboard/faculty/coursework-projects',
      {},
    );
    const facultyEsc = this.escHtmlPlain(
      (await this.facultyGreetingName(to, facultyName)) || 'there',
    );
    const studentEsc = this.escHtmlPlain(
      studentName?.trim() ? studentName.trim() : 'A student',
    );
    const titleEsc = this.escHtmlPlain(projectTitle);
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <p>Dear ${facultyEsc},</p>
        <p><strong>${studentEsc}</strong> has submitted the coursework report "<strong>${titleEsc}</strong>" on <strong>CIEL PK</strong>.</p>
        <p>Please log in to <a href="${reviewLink}">CIELPK.com</a> to review the coursework.</p>
        <p>Best regards,<br><strong>CIEL PK Team</strong></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `${studentName?.trim() || 'A student'} submitted a coursework report for your review: ${projectTitle}`,
        html,
      });
      this.logger.log(`Coursework submission review email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send coursework submission review email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  /**
   * Quick Community Impact log submitted: the named faculty member gets the activity flashcard and
   * Approve / Request Revision / Reject buttons. Each button opens a page that shows the record and
   * asks once more before recording; acting there needs the faculty member signed in with this email.
   */
  async sendQuickWorkSubmittedForReview(input: {
    /** Sealed token for the emailed review page. */
    reviewToken: string;
    to: string;
    facultyName: string;
    leadName: string;
    title: string;
    participants: number;
    card: {
      activityType: string;
      activityDate: string | null;
      startTime: string | null;
      endTime: string | null;
      location: string;
      university: string;
      department: string;
      sdg: number | null;
      /** Other goals besides the main one (older callers omit it). */
      secondarySdgs?: number[];
      peopleReached: number | null;
      teamMinutes: number;
      evidenceCount: number;
      summary: string;
    };
  }): Promise<void> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    // After signing in, land on the faculty Quick Community Impact queue (not the dashboard home).
    const loginLink = this.buildFrontendLink('/login', {
      next: '/dashboard/faculty/quick-work',
    });
    const reviewLink = (action: string) =>
      this.buildFrontendLink('/quick-impact/faculty-review', {
        token: input.reviewToken,
        action,
      });
    const esc = (v: string | null | undefined) => this.escHtmlPlain(v ?? '');
    const title = input.title?.trim() || 'an activity';
    const c = input.card;
    const hours = Math.round((c.teamMinutes / 60) * 100) / 100;
    const summary =
      c.summary.length > 320 ? `${c.summary.slice(0, 317)}…` : c.summary;
    const row = (label: string, value: string) =>
      value
        ? `<tr><td style="padding: 4px 12px 4px 0; color: #6b7c86; font-size: 13px; vertical-align: top; white-space: nowrap;">${label}</td><td style="padding: 4px 0; color: #16313d; font-size: 13px;">${value}</td></tr>`
        : '';
    const when = [
      esc(c.activityDate),
      c.startTime && c.endTime
        ? `${esc(c.startTime)}–${esc(c.endTime)} PKT`
        : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const flashcard = `
        <div style="margin: 20px 0; border: 1px solid #dcebee; border-radius: 12px; overflow: hidden;">
          <div style="background-color: #0e7d74; color: #ffffff; padding: 12px 16px;">
            <div style="font-size: 11px; letter-spacing: 1px; text-transform: uppercase; opacity: 0.85;">Quick Community Impact</div>
            <div style="font-size: 17px; font-weight: bold; margin-top: 2px;">${esc(title)}</div>
          </div>
          <div style="padding: 12px 16px;">
            <table style="border-collapse: collapse; width: 100%;">
              ${row('Activity', esc(c.activityType))}
              ${row('When', when)}
              ${row('Venue', esc(c.location))}
              ${row('Submitted by', esc(input.leadName))}
              ${row('Institution', [esc(c.university), esc(c.department)].filter(Boolean).join(' · '))}
              ${row('Participants', `${input.participants} · ${hours} team hours`)}
              ${row(
                'SDG',
                [c.sdg, ...(c.secondarySdgs ?? [])]
                  .filter((n): n is number => typeof n === 'number')
                  .map((n, i) =>
                    i === 0 && c.secondarySdgs?.length
                      ? `SDG ${n} (main)`
                      : `SDG ${n}`,
                  )
                  .join(', '),
              )}
              ${row('People reached', c.peopleReached != null ? String(c.peopleReached) : '')}
              ${row('Evidence', `${c.evidenceCount} file${c.evidenceCount === 1 ? '' : 's'}`)}
            </table>
            ${summary ? `<p style="margin: 10px 0 0; font-size: 13px; color: #16313d; line-height: 1.5;">${esc(summary)}</p>` : ''}
          </div>
        </div>`;
    const button = (
      label: string,
      href: string,
      primary: boolean,
      color: string,
    ) =>
      `<a href="${href}" style="display: inline-block; margin: 0 8px 8px 0; padding: 10px 18px; border-radius: 6px; font-weight: bold; text-decoration: none; ${
        primary
          ? `background-color: ${color}; color: #ffffff;`
          : `background-color: #ffffff; color: ${color}; border: 1px solid ${color};`
      }">${label}</a>`;
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <p>Dear ${esc((await this.facultyGreetingName(input.to, input.facultyName)) || 'Faculty Member')},</p>
        <p>${esc(input.leadName?.trim() || 'A student')} has submitted <strong>${esc(title)}</strong> under Quick Community Impact and named you as the coordinating faculty member. Please review the activity flashcard below and select Approve, Request Revision or Reject.</p>
        <p>Each button opens the activity on CIEL PK. Sign in with this email address to record your decision. New to CIEL PK? Sign up as faculty with the same email. You can also review it from your dashboard at <a href="${loginLink}">cielpk.com</a>.</p>
        ${flashcard}
        <p style="margin: 18px 0 10px;">
          ${button('Approve', reviewLink('approve'), true, '#0e7d74')}
          ${button('Request Revision', reviewLink('changes'), false, '#916b21')}
          ${button('Reject', reviewLink('reject'), false, '#ac3c3c')}
        </p>
        <p>Best regards,<br><strong>CIEL PK Team</strong></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to: input.to,
        subject: `Quick Community Impact to review: ${title}`,
        html,
      });
      this.logger.log(`Quick-work review email sent to ${input.to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send quick-work review email to ${input.to}`,
        (error as Error).stack,
      );
    }
  }

  /** Quick Community Impact: a lead added this student to an activity; ask them to confirm they took part. */
  async sendQuickWorkTeamInvite(input: {
    /** Sealed token for the one-click confirm / decline page. */
    respondToken: string;
    to: string;
    name: string;
    leadName: string;
    title: string;
    activityDate: string | null;
  }): Promise<void> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    // After signing in, land on the student's Quick Impact Log, where the invite can be answered.
    const loginLink = this.buildFrontendLink('/login', {
      next: '/dashboard/student/paths/community-service/quick-work',
    });
    const buttons = this.quickWorkAnswerButtons(
      input.respondToken,
      'Approve',
      'Reject',
    );
    const title = input.title?.trim() || 'an activity';
    const titleEsc = this.escHtmlPlain(title);
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <p>Dear ${this.escHtmlPlain(input.name?.trim() || 'Student')},</p>
        <p>${this.escHtmlPlain(input.leadName?.trim() || 'A student')} added you to <strong>${titleEsc}</strong> under Quick Community Impact. If you took part, approve it so your hours can be counted; the activity may be submitted without waiting for you, and hours are credited only to teammates who approve before CIEL PK’s final decision. If you didn’t take part, reject it.</p>
        <p>You can also answer from your Quick Impact Log after signing in at <a href="${loginLink}">cielpk.com</a>.</p>
        ${buttons}
        <p>Best regards,<br><strong>CIEL PK Team</strong></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to: input.to,
        subject: `Confirm you took part in ${title} (Quick Community Impact)`,
        html,
      });
      this.logger.log(`Quick-work team invite email sent to ${input.to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send quick-work team invite email to ${input.to}`,
        (error as Error).stack,
      );
    }
  }

  /**
   * Quick Community Impact: the lead named a teammate who has no CIEL student account yet. Invites
   * them to sign up with this same email, after which the activity waits for their approval.
   */
  async sendQuickWorkSignupInvite(input: {
    /** Sealed token for the approve / reject page (works once they have an account). */
    respondToken: string;
    to: string;
    name: string;
    leadName: string;
    title: string;
    activityDate: string | null;
  }): Promise<void> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const next = '/dashboard/student/paths/community-service/quick-work';
    const signupLink = this.buildFrontendLink('/signup', {
      role: 'student',
      email: input.to,
      next,
    });
    const loginLink = this.buildFrontendLink('/login', { next });
    const buttons = this.quickWorkAnswerButtons(
      input.respondToken,
      'Approve',
      'Reject',
    );
    const title = input.title?.trim() || 'an activity';
    const titleEsc = this.escHtmlPlain(title);
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <p>Dear ${this.escHtmlPlain(input.name?.trim() || 'Student')},</p>
        <p>${this.escHtmlPlain(input.leadName?.trim() || 'A student')} added you to <strong>${titleEsc}</strong> under Quick Community Impact on CIEL PK. You don’t have a CIEL student account yet, so please sign up first. The activity may be submitted without waiting for you, but your hours can be counted only if you sign up and approve it before CIEL PK’s final decision.</p>
        <p style="margin: 22px 0;">
          <a href="${signupLink}" style="background-color: #0e7d74; color: #ffffff; padding: 11px 22px; text-decoration: none; border-radius: 6px; font-weight: bold;">Create your student account</a>
        </p>
        <p style="font-size: 13px; color: #555;">Sign up as a <strong>student</strong> with this same email address (${this.escHtmlPlain(input.to)}). Already have an account? <a href="${loginLink}">Sign in</a>.</p>
        <p>After signing up, approve or reject here, or from your Quick Impact Log:</p>
        ${buttons}
        <p>Best regards,<br><strong>CIEL PK Team</strong></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to: input.to,
        subject: `Sign up to confirm you took part in ${title} (Quick Community Impact)`,
        html,
      });
      this.logger.log(`Quick-work signup invite email sent to ${input.to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send quick-work signup invite email to ${input.to}`,
        (error as Error).stack,
      );
    }
  }

  /**
   * Asks the named faculty supervisor to confirm a student (or team) before their impact report can
   * start. Returns whether delivery succeeded so a student-triggered reminder can say so.
   */
  async sendReportSupervisionRequest(input: {
    to: string;
    facultyName?: string | null;
    studentName: string;
    title: string;
    teamSize: number;
  }): Promise<boolean> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const link = this.buildFrontendLink('/login', {
      next: '/dashboard/faculty/report-supervision',
    });
    const title = input.title?.trim() || 'a community service opportunity';
    const titleEsc = this.escHtmlPlain(title);
    const studentEsc = this.escHtmlPlain(
      input.studentName?.trim() || 'A student',
    );
    const who =
      input.teamSize > 1
        ? `${studentEsc} (team lead, ${input.teamSize} members)`
        : studentEsc;
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <p>Dear ${this.escHtmlPlain((await this.facultyGreetingName(input.to, input.facultyName)) || 'Faculty Member')},</p>
        <p><strong>${who}</strong> named you as the primary faculty supervisor for <strong>${titleEsc}</strong> on CIEL PK and wants to start the impact report.</p>
        <p>Please confirm that you supervise this student. The report can start only after you confirm. If this is not your student, ignore this email and contact CIEL PK.</p>
        <p style="margin: 22px 0;">
          <a href="${link}" style="background-color: #0e7d74; color: #ffffff; padding: 11px 22px; text-decoration: none; border-radius: 6px; font-weight: bold;">Review and confirm</a>
        </p>
        <p style="font-size: 13px; color: #555;">Sign in with this email address (${this.escHtmlPlain(input.to)}). New to CIEL PK? Sign up as faculty with the same email.</p>
        <p>Best regards,<br><strong>CIEL PK Team</strong></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to: input.to,
        subject: `Confirm supervision so ${input.studentName?.trim() || 'your student'} can start the report: ${title}`,
        html,
      });
      this.logger.log(`Report supervision request sent to ${input.to}`);
      return true;
    } catch (error) {
      this.logger.error(
        `Failed to send report supervision request to ${input.to}`,
        (error as Error).stack,
      );
      return false;
    }
  }

  /** Approve / reject buttons for a Quick Community Impact invite; each opens a page that asks once more before recording. */
  private quickWorkAnswerButtons(
    token: string,
    acceptLabel: string,
    declineLabel: string,
  ): string {
    const yes = this.buildFrontendLink('/quick-impact/respond', {
      token,
      answer: 'accept',
    });
    const no = this.buildFrontendLink('/quick-impact/respond', {
      token,
      answer: 'decline',
    });
    return `
        <p style="margin: 22px 0;">
          <a href="${yes}" style="background-color: #0e7d74; color: #ffffff; padding: 11px 22px; text-decoration: none; border-radius: 6px; font-weight: bold; margin-right: 10px;">${this.escHtmlPlain(acceptLabel)}</a>
          <a href="${no}" style="background-color: #ffffff; color: #ac3c3c; padding: 10px 22px; text-decoration: none; border-radius: 6px; font-weight: bold; border: 1px solid #e6c7c5;">${this.escHtmlPlain(declineLabel)}</a>
        </p>`;
  }

  /** Student-triggered nudge to the reviewing faculty. Unlike the submit-time mails this RETURNS
   * whether delivery succeeded, because the student is told "sent" / "could not send" in the UI. */
  async sendCourseworkReviewReminder(
    to: string,
    studentName: string,
    projectTitle: string,
    facultyName?: string,
    submittedAt?: Date | null,
  ): Promise<boolean> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const reviewLink = this.buildFrontendLink(
      '/dashboard/faculty/coursework-projects',
      {},
    );
    const facultyEsc = this.escHtmlPlain(
      (await this.facultyGreetingName(to, facultyName)) || 'there',
    );
    const studentEsc = this.escHtmlPlain(
      studentName?.trim() ? studentName.trim() : 'A student',
    );
    const titleEsc = this.escHtmlPlain(projectTitle);
    const waitingDays =
      submittedAt instanceof Date && !Number.isNaN(submittedAt.getTime())
        ? Math.max(
            0,
            Math.floor((Date.now() - submittedAt.getTime()) / 86_400_000),
          )
        : null;
    const waitingLine =
      waitingDays === null
        ? ''
        : `<p>It has been waiting for your review for <strong>${waitingDays} day${waitingDays === 1 ? '' : 's'}</strong>.</p>`;
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <p>Dear ${facultyEsc},</p>
        <p>A friendly reminder from <strong>${studentEsc}</strong>: the coursework report "<strong>${titleEsc}</strong>" is still awaiting your approval on <strong>CIEL PK</strong>.</p>
        ${waitingLine}
        <p>Please log in to <a href="${reviewLink}">CIELPK.com</a> to review it. Approving it makes the record live in the Merit Model rankings.</p>
        <p>Best regards,<br><strong>CIEL PK Team</strong></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `Reminder: "${projectTitle}" is awaiting your review on CIEL PK`,
        html,
      });
      this.logger.log(`Coursework review reminder email sent to ${to}`);
      return true;
    } catch (error) {
      this.logger.error(
        `Failed to send coursework review reminder email to ${to}`,
        (error as Error).stack,
      );
      return false;
    }
  }

  async sendCourseworkSubmissionConfirmation(
    to: string,
    studentFirstName: string,
    projectTitle: string,
  ): Promise<void> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const titleEsc = this.escHtmlPlain(projectTitle);
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Your coursework was submitted</h2>
        <p>${this.escHtmlPlain(studentFirstName)}, your coursework project has been sent to your faculty for review:</p>
        <p style="font-size:16px;"><strong>${titleEsc}</strong></p>
        <p style="margin-top:20px;color:#555;">You'll be notified as soon as a decision is made.</p>
        <p style="margin-top:24px;">Regards,<br><strong>CIEL PK Team</strong><br><span style="font-size:13px;color:#64748b;">Community Impact Education Lab</span></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `CIEL PK — your coursework was submitted: ${projectTitle}`,
        html,
      });
      this.logger.log(`Coursework submission confirmation sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send coursework submission confirmation to ${to}`,
        (error as Error).stack,
      );
    }
  }

  async sendCourseworkResubmittedForReview(
    to: string,
    studentName: string,
    projectTitle: string,
  ): Promise<void> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const reviewLink = this.buildFrontendLink(
      '/dashboard/faculty/coursework-projects',
      {},
    );
    const studentEsc = this.escHtmlPlain(
      studentName?.trim() ? studentName.trim() : 'A student',
    );
    const titleEsc = this.escHtmlPlain(projectTitle);
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Coursework resubmitted for review</h2>
        <p><strong>${studentEsc}</strong> updated and resubmitted a coursework project you're reviewing:</p>
        <p style="font-size:16px;"><strong>${titleEsc}</strong></p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${reviewLink}" style="background-color: #4CAF50; color: white; padding: 14px 30px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Open Coursework Review</a>
        </div>
        <p style="margin-top:24px;">Regards,<br><strong>CIEL PK Team</strong><br><span style="font-size:13px;color:#64748b;">Community Impact Education Lab</span></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `CIEL PK — coursework resubmitted for review: ${projectTitle}`,
        html,
      });
      this.logger.log(`Coursework resubmission review email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send coursework resubmission review email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  /** Shared across Coursework/FYP (and any future path) — fires once, the moment a faculty/
   * supervisor email is first attached to a draft record, naming the student to the faculty member. */
  async sendPathProjectConnectedToFaculty(
    to: string,
    facultyName: string,
    studentName: string,
    pathLabel: string,
    projectTitle: string,
    dashboardPath: string,
    recordNoun: string = 'record',
    recordId?: string | null,
  ): Promise<void> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const dashboardLink = this.buildFrontendLink(dashboardPath, {});
    const facultyEsc = this.escHtmlPlain(
      (await this.facultyGreetingName(to, facultyName)) || 'there',
    );
    const studentEsc = this.escHtmlPlain(
      studentName?.trim() ? studentName.trim() : 'A student',
    );
    const pathEsc = this.escHtmlPlain(pathLabel);
    const nounEsc = this.escHtmlPlain(recordNoun);
    const titleBlock = projectTitle?.trim()
      ? `<p style="margin:12px 0;padding:10px 14px;background:#f5f7f6;border-left:4px solid #174b43;border-radius:4px;"><span style="font-size:12px;color:#666;">${pathEsc} title</span><br><strong>${this.escHtmlPlain(projectTitle.trim())}</strong>${recordId ? `<br><span style="font-size:12px;color:#666;">ID <strong>${this.escHtmlPlain(recordId)}</strong></span>` : ''}</p>`
      : '';
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <p>Dear ${facultyEsc},</p>
        <p><strong>${studentEsc}</strong> has created a ${pathEsc} ${nounEsc} on <strong>CIEL PK</strong> and selected you as their faculty supervisor.</p>
        ${titleBlock}
        <p>Please log in to <a href="${dashboardLink}">CIELPK.com</a> to review the ${nounEsc.toLowerCase()}.</p>
        <p>Best regards,<br><strong>CIEL PK Team</strong></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `${studentName?.trim() || 'A student'} selected you as their faculty supervisor${projectTitle?.trim() ? ` — ${projectTitle.trim()}` : ''} on CIEL PK`,
        html,
      });
      this.logger.log(
        `${pathLabel} connection email sent to faculty ${to} for "${projectTitle}"`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to send ${pathLabel} connection email to faculty ${to}`,
        (error as Error).stack,
      );
    }
  }

  /** Shared across Coursework/FYP — tells a university's CIEL PK account that one of its students
   * has started a record, naming the project and (when chosen) the faculty supervisor. */
  async sendPathProjectConnectedToUniversity(
    to: string,
    universityName: string,
    studentName: string,
    facultyName: string | undefined,
    pathLabel: string,
    projectTitle: string,
    dashboardPath: string,
    recordNoun: string = 'record',
    recordId?: string | null,
  ): Promise<void> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const dashboardLink = this.buildFrontendLink(dashboardPath, {});
    const uniEsc = this.escHtmlPlain(
      universityName?.trim() || 'your university',
    );
    const studentEsc = this.escHtmlPlain(studentName?.trim() || 'A student');
    const pathEsc = this.escHtmlPlain(pathLabel);
    const nounEsc = this.escHtmlPlain(recordNoun);
    const titleBlock = projectTitle?.trim()
      ? `<p style="margin:12px 0;padding:10px 14px;background:#f5f7f6;border-left:4px solid #174b43;border-radius:4px;"><span style="font-size:12px;color:#666;">${pathEsc} title</span><br><strong>${this.escHtmlPlain(projectTitle.trim())}</strong>${recordId ? `<br><span style="font-size:12px;color:#666;">ID <strong>${this.escHtmlPlain(recordId)}</strong></span>` : ''}</p>`
      : '';
    const facultyLine = facultyName?.trim()
      ? `<p>Faculty supervisor: <strong>${this.escHtmlPlain(facultyName.trim())}</strong></p>`
      : '';
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <p>Dear ${uniEsc} team,</p>
        <p><strong>${studentEsc}</strong>, a student of ${uniEsc}, has created a ${pathEsc} ${nounEsc.toLowerCase()} on <strong>CIEL PK</strong>.</p>
        ${titleBlock}
        ${facultyLine}
        <p>You can follow its progress from your university dashboard at <a href="${dashboardLink}">CIELPK.com</a>.</p>
        <p>Best regards,<br><strong>CIEL PK Team</strong></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `${studentName?.trim() || 'A student'} started a ${pathLabel} ${recordNoun.toLowerCase()}${projectTitle?.trim() ? ` — ${projectTitle.trim()}` : ''} on CIEL PK`,
        html,
      });
      this.logger.log(
        `${pathLabel} connection email sent to university ${to} for "${projectTitle}"`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to send ${pathLabel} connection email to university ${to}`,
        (error as Error).stack,
      );
    }
  }

  /** Shared across Coursework/FYP — a lightweight heads-up to the CIEL PK team (Super Admin) whenever
   * a new record connects a student to a faculty member. */
  async sendPathProjectConnectedToCielPk(
    studentName: string,
    facultyName: string | undefined,
    universityName: string | undefined,
    pathLabel: string,
    projectTitle: string,
    recordNoun: string = 'record',
  ): Promise<void> {
    const to =
      this.configService.get<string>('CIEL_PK_NOTIFY_EMAIL') ||
      'admin@cielpk.com';
    const from =
      this.configService.get<string>('MAIL_ADMIN_FROM') ||
      'CIEL Admin <admin@cielpk.com>';
    const pathEsc = this.escHtmlPlain(pathLabel);
    const nounEsc = this.escHtmlPlain(recordNoun);
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <p>Dear Super Admin,</p>
        <p>A new ${nounEsc.toLowerCase()} has been created under <strong>${pathEsc}</strong> on <strong>CIEL PK</strong>.</p>
        <p>Please log in to <a href="${this.buildFrontendLink('/', {})}">CIELPK.com</a> to review the ${nounEsc.toLowerCase()} and monitor its progress.</p>
        <p>Best regards,<br><strong>CIEL PK Team</strong></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `New ${pathLabel} ${recordNoun.toLowerCase()} created on CIEL PK`,
        html,
      });
      this.logger.log(
        `${pathLabel} connection heads-up sent to CIEL PK (${to}) — ${studentName} / ${facultyName ?? 'no faculty'} / ${universityName ?? 'no university'} / "${projectTitle}"`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to send ${pathLabel} connection heads-up to CIEL PK`,
        (error as Error).stack,
      );
    }
  }

  async sendCourseworkApproved(
    to: string,
    studentFirstName: string,
    projectTitle: string,
  ): Promise<void> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const wallLink = this.buildFrontendLink(
      '/dashboard/student/paths/course-project',
      { view: 'wall' },
    );
    const titleEsc = this.escHtmlPlain(projectTitle);
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Coursework approved 🎉</h2>
        <p>${this.escHtmlPlain(studentFirstName)}, your coursework project has been approved:</p>
        <p style="font-size:16px;"><strong>${titleEsc}</strong></p>
        <p>It now hangs on your Impact Wall. Please wait for the end-of-semester AI ranking and badge allocation.</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${wallLink}" style="background-color: #4CAF50; color: white; padding: 14px 30px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Open My Impact Wall</a>
        </div>
        <p style="margin-top:24px;">Regards,<br><strong>CIEL PK Team</strong><br><span style="font-size:13px;color:#64748b;">Community Impact Education Lab</span></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `CIEL PK — coursework approved: ${projectTitle}`,
        html,
      });
      this.logger.log(`Coursework approval email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send coursework approval email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  async sendCourseworkRevisionRequested(
    to: string,
    studentFirstName: string,
    projectTitle: string,
    note?: string | null,
  ): Promise<void> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const titleEsc = this.escHtmlPlain(projectTitle);
    const feedbackBlock =
      note && note.trim()
        ? `<p style="margin:16px 0 0 0;"><strong>Notes from your faculty:</strong></p><p style="background:#fffbeb;border-left:4px solid #f59e0b;padding:12px 14px;margin:8px 0 0 0;color:#374151;">${this.escHtmlPlain(note.trim())}</p>`
        : '';
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Revision requested on your coursework</h2>
        <p>${this.escHtmlPlain(studentFirstName)}, your coursework needs a revision before it can be approved:</p>
        <p style="font-size:16px;"><strong>${titleEsc}</strong></p>
        ${feedbackBlock}
        <p style="margin-top:20px;color:#555;">Open the report, fix, and resubmit — nothing is penalised.</p>
        <p style="margin-top:24px;">Regards,<br><strong>CIEL PK Team</strong><br><span style="font-size:13px;color:#64748b;">Community Impact Education Lab</span></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `CIEL PK — revision requested on your coursework: ${projectTitle}`,
        html,
      });
      this.logger.log(`Coursework revision-requested email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send coursework revision-requested email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  async sendCourseworkRejected(
    to: string,
    studentFirstName: string,
    projectTitle: string,
    note?: string | null,
  ): Promise<void> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const titleEsc = this.escHtmlPlain(projectTitle);
    const feedbackBlock =
      note && note.trim()
        ? `<p style="margin:16px 0 0 0;"><strong>Feedback from your faculty:</strong></p><p style="background:#f9fafb;border-left:4px solid #ef4444;padding:12px 14px;margin:8px 0 0 0;color:#374151;">${this.escHtmlPlain(note.trim())}</p>`
        : '';
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Coursework not approved</h2>
        <p>${this.escHtmlPlain(studentFirstName)}, your coursework project was not approved:</p>
        <p style="font-size:16px;"><strong>${titleEsc}</strong></p>
        ${feedbackBlock}
        <p style="margin-top:24px;">Regards,<br><strong>CIEL PK Team</strong><br><span style="font-size:13px;color:#64748b;">Community Impact Education Lab</span></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `CIEL PK — coursework not approved: ${projectTitle}`,
        html,
      });
      this.logger.log(`Coursework rejection email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send coursework rejection email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  async sendCourseworkRankNotification(
    to: string,
    studentFirstName: string,
    projectTitle: string,
    rank: number,
    of: number,
    scope: string,
    badgeLevel: string,
    previousRank?: number | null,
  ): Promise<void> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const wallLink = this.buildFrontendLink(
      '/dashboard/student/paths/course-project',
      { view: 'wall' },
    );
    const titleEsc = this.escHtmlPlain(projectTitle);
    const movementLine =
      previousRank == null
        ? ''
        : previousRank > rank
          ? `<p style="color:#16a34a;margin:8px 0 0 0;">↑ Up from #${previousRank}</p>`
          : previousRank < rank
            ? `<p style="color:#dc2626;margin:8px 0 0 0;">↓ Down from #${previousRank}</p>`
            : `<p style="color:#64748b;margin:8px 0 0 0;">— Unchanged</p>`;
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">Your coursework ranked #${rank} 🏅</h2>
        <p>${this.escHtmlPlain(studentFirstName)}, your coursework project ranked in ${this.escHtmlPlain(scope)}:</p>
        <p style="font-size:16px;"><strong>${titleEsc}</strong></p>
        <div style="background-color: #f9f9f9; padding: 15px; border-left: 4px solid #f59e0b; margin: 20px 0;">
          <p style="margin:0;"><strong>Rank:</strong> #${rank} of ${of}</p>
          <p style="margin:4px 0 0 0;"><strong>Badge:</strong> ${this.escHtmlPlain(badgeLevel)}</p>
          ${movementLine}
        </div>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${wallLink}" style="background-color: #4CAF50; color: white; padding: 14px 30px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Open My Impact Wall</a>
        </div>
        <p style="margin-top:24px;">Regards,<br><strong>CIEL PK Team</strong><br><span style="font-size:13px;color:#64748b;">Community Impact Education Lab</span></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `CIEL PK — your coursework ranked #${rank}: ${projectTitle}`,
        html,
      });
      this.logger.log(`Coursework rank notification email sent to ${to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send coursework rank notification email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  async sendStudentImpactReportFacultyDecision(
    to: string,
    studentFirstName: string,
    projectTitle: string,
    status: 'approved' | 'rejected' | 'revision_requested',
    note?: string | null,
  ): Promise<void> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const titleEsc = this.escHtmlPlain(projectTitle);
    const nameEsc = this.escHtmlPlain(studentFirstName);
    const feedbackBlock =
      note && note.trim()
        ? `<p style="margin:16px 0 0 0;"><strong>Notes from faculty:</strong></p><p style="background:#fffbeb;border-left:4px solid #f59e0b;padding:12px 14px;margin:8px 0 0 0;color:#374151;">${this.escHtmlPlain(note.trim())}</p>`
        : '';
    const copy =
      status === 'approved'
        ? {
            heading: 'Your impact report was approved',
            body: `${nameEsc}, faculty approved your community service report:`,
            next: 'Scores, certificate and the public flashcard unlock after CIEL PK completes verification.',
            subject: `CIEL PK — impact report approved: ${projectTitle}`,
          }
        : status === 'revision_requested'
          ? {
              heading: 'Revision requested on your impact report',
              body: `${nameEsc}, faculty sent your community service report back for edits:`,
              next: 'Open Action Required, fix the notes below, and resubmit — the same flow continues.',
              subject: `CIEL PK — revision requested: ${projectTitle}`,
            }
          : {
              heading: 'Your impact report was rejected',
              body: `${nameEsc}, faculty rejected your community service report:`,
              next: 'This reporting process has ended. You will not resubmit this report.',
              subject: `CIEL PK — impact report rejected: ${projectTitle}`,
            };
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">${copy.heading}</h2>
        <p>${copy.body}</p>
        <p style="font-size:16px;"><strong>${titleEsc}</strong></p>
        ${feedbackBlock}
        <p style="margin-top:20px;color:#555;">${copy.next}</p>
        <p style="margin-top:24px;">Regards,<br><strong>CIEL PK Team</strong><br><span style="font-size:13px;color:#64748b;">Community Impact Education Lab</span></p>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: copy.subject,
        html,
      });
    } catch (error) {
      this.logger.error(
        `Failed student impact-report ${status} email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  /** CIEL PK Admin sent a report back (revision), reopened it (unlock), or retracted an
   * already-published report (closed) — tell the student what happened. */
  async sendStudentReportAdminDecision(
    to: string,
    studentFirstName: string,
    projectTitle: string,
    kind: 'revision' | 'unlocked' | 'closed',
    note?: string | null,
  ): Promise<void> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const titleEsc = this.escHtmlPlain(projectTitle);
    const nameEsc = this.escHtmlPlain(studentFirstName);
    const copy =
      kind === 'revision'
        ? {
            heading: 'Your impact report needs changes',
            body: `${nameEsc}, CIEL PK reviewed your community service report and sent it back for edits:`,
            next: 'Open the report, fix the points below, and submit it again.',
            subject: `CIEL PK — changes requested: ${projectTitle}`,
          }
        : kind === 'closed'
          ? {
              heading: 'Your impact report was closed',
              body: `${nameEsc}, CIEL PK has closed your previously published community service report and removed it from published results:`,
              next: 'Contact your faculty supervisor or CIEL PK if you have questions about this decision.',
              subject: `CIEL PK — report closed: ${projectTitle}`,
            }
          : {
              heading: 'Your impact report was reopened',
              body: `${nameEsc}, CIEL PK reopened your community service report so you can update it:`,
              next: 'Open the report, make your updates, and submit it again.',
              subject: `CIEL PK — report reopened: ${projectTitle}`,
            };
    const noteBlock =
      note && note.trim()
        ? `<p style="margin:16px 0 0 0;"><strong>Notes from CIEL PK:</strong></p><p style="background:#fffbeb;border-left:4px solid #f59e0b;padding:12px 14px;margin:8px 0 0 0;color:#374151;">${this.escHtmlPlain(note.trim())}</p>`
        : '';
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #333;">${copy.heading}</h2>
        <p>${copy.body}</p>
        <p style="font-size:16px;"><strong>${titleEsc}</strong></p>
        ${noteBlock}
        <p style="margin-top:20px;color:#555;">${copy.next}</p>
        <p style="margin-top:24px;">Regards,<br><strong>CIEL PK Team</strong><br><span style="font-size:13px;color:#64748b;">Community Impact Education Lab</span></p>
      </div>
    `;
    try {
      await this.sendMailReliable({ from, to, subject: copy.subject, html });
    } catch (error) {
      this.logger.error(
        `Failed student report ${kind} email to ${to}`,
        (error as Error)?.stack,
      );
    }
  }

  /**
   * Section 9.5 follow-up: the partner / responsible person is asked, after the report was
   * published, whether each distinct benefit has continued. One email per dispatch kind
   * (initial, reminder 1, final reminder, manual); the link opens a no-login response page.
   * Throws when the transport fails so the scheduler can record the failure and retry.
   */
  async sendFollowUpVerification(input: {
    to: string;
    recipientName: string;
    kind: 'initial' | 'reminder1' | 'reminder2' | 'manual';
    intro: string;
    subject: string;
    projectRef: {
      title: string;
      projectId: string;
      reportId: string;
      host: string;
      university: string;
      location: string;
      periodStart: string;
      periodEnd: string;
      objective: string;
      beneficiaries: string;
    };
    questions: Array<{
      activityTitle: string;
      questionText: string;
      countLabel?: string | null;
    }>;
    reviewLink: string;
    declineLink: string;
    dueDate: string;
  }): Promise<{ messageId: string | null }> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const e = (v: string | null | undefined) => this.escHtmlPlain(v || '');
    const pretty = (iso: string) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || 'Not set';
      const d = new Date(`${iso}T12:00:00Z`);
      return d.toLocaleDateString('en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC',
      });
    };
    const ref = input.projectRef;
    const name = input.recipientName?.trim() || 'Partner Representative';
    const minutes = Math.max(1, input.questions.length);
    const refRows: Array<[string, string]> = [
      ['Project', ref.title],
      ['Project ID', ref.projectId],
      ['Report ID', ref.reportId],
      ['Host organisation', ref.host],
      ['University', ref.university],
      ['Location', ref.location],
      [
        'Project period',
        [ref.periodStart, ref.periodEnd]
          .filter(Boolean)
          .map(pretty)
          .join(' – '),
      ],
      ['Beneficiary group', ref.beneficiaries],
      ['Follow-up due', pretty(input.dueDate)],
    ];
    const refHtml = refRows
      .filter(([, v]) => v && v.trim())
      .map(
        ([k, v]) =>
          `<tr><td style="padding:4px 10px 4px 0;color:#64748b;font-size:13px;white-space:nowrap;vertical-align:top;">${e(k)}</td><td style="padding:4px 0;font-size:13px;color:#0f172a;">${e(v)}</td></tr>`,
      )
      .join('');
    const questionsHtml = input.questions
      .map(
        (q, i) =>
          `<div style="border:1px solid #d9e8e5;border-radius:10px;padding:12px 14px;margin:0 0 10px 0;background:#fff;"><div style="font-size:12px;font-weight:700;color:#0c746e;">${i + 1}. ${e(q.activityTitle)}</div><div style="font-size:14px;color:#0f172a;margin-top:4px;">${e(q.questionText)}</div><div style="font-size:11px;color:#5f7b80;margin-top:6px;">Choose: Yes · Partially · No · Unable to verify${q.countLabel ? ` · Optional number: ${e(q.countLabel)}` : ''}</div></div>`,
      )
      .join('');
    const questionsText = input.questions
      .map(
        (q, i) =>
          `${i + 1}. ${q.activityTitle}\n   ${q.questionText}\n   Answer: Yes / Partially / No / Unable to verify${q.countLabel ? ` (optional count: ${q.countLabel})` : ''}`,
      )
      .join('\n\n');
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 640px; margin: 0 auto; padding: 0; border: 1px solid #e0e0e0; border-radius: 12px; overflow:hidden;">
        <div style="background:#0c746e;color:#fff;padding:20px 24px;">
          <div style="font-size:11px;letter-spacing:.12em;text-transform:uppercase;opacity:.85;">CIEL PK · Sustainability follow-up</div>
          <h2 style="margin:6px 0 0 0;font-size:20px;">How is your community project doing now?</h2>
          <div style="font-size:12px;opacity:.9;margin-top:4px;">Project-specific follow-up · ${e(pretty(input.dueDate))}</div>
        </div>
        <div style="padding:22px 24px;color:#0f172a;">
          <p>Dear ${e(name)},</p>
          <p>${e(input.intro)}</p>
          <p><strong>Here is the exact project we are referring to:</strong></p>
          <table style="border-collapse:collapse;background:#f5fbfa;border:1px solid #d9e8e5;border-radius:10px;padding:10px;width:100%;">${refHtml}</table>
          ${ref.objective ? `<p style="margin-top:14px;"><strong>Original project goal:</strong> ${e(ref.objective)}</p>` : ''}
          <p><strong>We are checking these distinct results:</strong></p>
          ${questionsHtml}
          <p>It takes around ${minutes}–${minutes + 1} minutes to respond. <strong>No account or registration is required.</strong></p>
          <div style="text-align:center;margin:22px 0;">
            <a href="${e(input.reviewLink)}" style="display:inline-block;background:#0c746e;color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:10px;">Review and confirm ${input.questions.length} question${input.questions.length === 1 ? '' : 's'} →</a>
          </div>
          <p style="font-size:12px;color:#64748b;">Your response will be linked to this project and recorded as partner-reported; it will not be presented as independently audited evidence.</p>
          <p style="font-size:12px;color:#64748b;">Not the correct contact? <a href="${e(input.declineLink)}" style="color:#b42318;">Decline / wrong representative</a>.</p>
          <p style="margin-top:22px;">Thank you for helping us understand which benefits have lasted.</p>
          <p>Warm regards,<br><strong>CIEL PK – Community Impact Education Lab</strong><br><span style="font-size:13px;color:#64748b;">www.cielpk.com</span></p>
        </div>
      </div>
    `;
    const text = `Dear ${name},\n\n${input.intro}\n\nPROJECT REFERENCE\n${refRows
      .filter(([, v]) => v && v.trim())
      .map(([k, v]) => `${k}: ${v}`)
      .join(
        '\n',
      )}\n${ref.objective ? `Original objective: ${ref.objective}\n` : ''}\nFOLLOW-UP QUESTIONS\n${questionsText}\n\nOpen your secure personal link to review and confirm your answers (no CIEL PK login required):\n${input.reviewLink}\n\nNot the correct contact? Decline here: ${input.declineLink}\n\nYour response will be linked to this project and will not be presented as independently audited evidence.\n\nRegards,\nCIEL PK – Community Impact Education Lab\nwww.cielpk.com`;
    const info = await this.sendMailReliable({
      from,
      to: input.to,
      subject: input.subject,
      html,
      text,
    });
    const messageId = (info as { messageId?: unknown })?.messageId;
    return { messageId: typeof messageId === 'string' ? messageId : null };
  }

  /** After Super Admin publishes, send the student Impact Package. Analysis report is attached for faculty / student / university only. */
  async sendReportPackagePublished(input: {
    to: string;
    audience: 'student' | 'faculty' | 'partner' | 'university' | 'admin';
    projectTitle: string;
    studentName: string;
    reviewHref: string;
    flashHref?: string;
    detailedHref?: string;
    analysisHref?: string;
    includeAnalysis?: boolean;
    evidenceCount?: number;
  }): Promise<void> {
    const to = String(input.to || '').trim();
    if (!to) return;
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const titleEsc = this.escHtmlPlain(input.projectTitle);
    const studentEsc = this.escHtmlPlain(input.studentName || 'Student');
    const audienceLabel: Record<typeof input.audience, string> = {
      student: 'your published impact report',
      faculty: 'the published faculty copy',
      partner: 'the published partner/NGO copy',
      university: 'the published university copy',
      admin: 'the published CIEL PK copy',
    };
    const withAnalysis = Boolean(input.includeAnalysis);
    const docs = withAnalysis
      ? `<ol style="padding-left:20px;line-height:1.7;">
          <li>${input.flashHref ? `<a href="${input.flashHref}">Impact flashcard</a>` : 'Impact flashcard'}</li>
          <li>${input.detailedHref ? `<a href="${input.detailedHref}">Detailed report</a>` : 'Detailed report'}</li>
          <li>Evidence gallery${typeof input.evidenceCount === 'number' ? ` (${input.evidenceCount})` : ''}</li>
          <li>${input.analysisHref ? `<a href="${input.analysisHref}">Analysis report</a>` : 'Analysis report'}</li>
        </ol>`
      : `<ol style="padding-left:20px;line-height:1.7;">
          <li>${input.flashHref ? `<a href="${input.flashHref}">Impact flashcard</a>` : 'Impact flashcard'}</li>
          <li>${input.detailedHref ? `<a href="${input.detailedHref}">Detailed report</a>` : 'Detailed report'}</li>
          <li>Evidence gallery${typeof input.evidenceCount === 'number' ? ` (${input.evidenceCount})` : ''}</li>
        </ol>
        <p style="font-size:13px;color:#64748b;">The analysis report is not included for Partner / NGO.</p>`;
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #0e7d74;">CIEL PK · Report published</h2>
        <p>Super Admin approved <strong>${studentEsc}</strong>'s report for <strong>${titleEsc}</strong>.</p>
        <p>This is ${audienceLabel[input.audience]}. ${withAnalysis ? 'The package has the student Impact Package plus the analysis report:' : 'The package is the student Impact Package (no analysis report):'}</p>
        ${docs}
        <div style="text-align:center;margin:28px 0;">
          <a href="${input.reviewHref}" style="background-color:#0e7d74;color:white;padding:12px 25px;text-decoration:none;border-radius:5px;font-weight:bold;">Open published package</a>
        </div>
      </div>
    `;
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `CIEL PK — published report package: ${input.projectTitle}`,
        html,
      });
    } catch (error) {
      this.logger.error(
        `Failed published-package email to ${to}`,
        (error as Error).stack,
      );
    }
  }

  /**
   * Section 5 resource contributor (donor / sponsor / partner / community member named in a verified
   * report): thank-you with the public contribution certificate; existing accounts are pointed at
   * their impact wall, everyone else is invited to register with the same email. Throws on failure
   * so the caller can record the row as not sent and retry on the next publish.
   */
  async sendResourceContributorAppreciation(input: {
    to: string;
    contributorName: string;
    projectTitle: string;
    leadName: string;
    resourceLine: string;
    purpose?: string | null;
    certificateHref: string;
    reportVerifyHref?: string | null;
    existingAccount?: boolean;
  }): Promise<void> {
    const to = String(input.to || '').trim();
    if (!to) return;
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const supportEmail =
      this.configService.get<string>('SUPPORT_EMAIL') || 'support@cielpk.com';
    const website = (
      this.configService.get<string>('FRONTEND_URL') || 'https://cielpk.com'
    ).replace(/\/+$/, '');
    const e = (v: string) => this.escHtmlPlain(v);
    const name = (input.contributorName || '').trim() || 'Contributor';
    const purpose = (input.purpose || '').trim().slice(0, 400);
    const accountHref = input.existingAccount
      ? this.buildFrontendLink('/login', { next: '/dashboard' })
      : this.buildFrontendLink('/signup', { email: to });
    const p =
      'margin:0 0 14px 0;font-size:15px;line-height:1.65;color:#1f2937;';
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color:#0e7d74;margin:0 0 6px 0;">Thank you for your contribution</h2>
        <p style="margin:0 0 18px 0;font-size:13px;color:#64748b;">CIEL PK · Verified community impact</p>
        <p style="${p}">Dear ${e(name)},</p>
        <p style="${p}">The student team led by <strong>${e(input.leadName)}</strong> has completed <strong>&ldquo;${e(input.projectTitle)}&rdquo;</strong>, and CIEL PK has verified the project report. The team named you as a contributor:</p>
        <div style="margin:0 0 16px 0;padding:14px 16px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;">
          <p style="margin:0;font-size:15px;color:#065f46;"><strong>${e(input.resourceLine)}</strong></p>
          ${purpose ? `<p style="margin:8px 0 0 0;font-size:14px;color:#1f2937;">What it made possible: ${e(purpose)}</p>` : ''}
        </div>
        <p style="${p}">Your contribution is now part of Pakistan&rsquo;s verified community impact record, with a certificate in your name.</p>
        <div style="text-align:center;margin:24px 0;">
          <a href="${input.certificateHref}" style="background-color:#0e7d74;color:white;padding:12px 25px;text-decoration:none;border-radius:5px;font-weight:bold;">View your contribution certificate</a>
        </div>
        ${input.reportVerifyHref ? `<p style="${p}text-align:center;font-size:14px;"><a href="${input.reportVerifyHref}" style="color:#0e7d74;">See the verified impact report</a></p>` : ''}
        ${
          input.existingAccount
            ? `<p style="${p}">This contribution now appears on the impact wall of your CIEL PK account (${e(to)}).</p>
        <div style="text-align:center;margin:18px 0;"><a href="${accountHref}" style="color:#0e7d74;font-weight:bold;">Sign in to see it</a></div>`
            : `<p style="${p}">To keep all your contributions in one place, register on CIEL PK with this email address (${e(to)}); every verified contribution will appear on your impact wall automatically.</p>
        <div style="text-align:center;margin:18px 0;"><a href="${accountHref}" style="color:#0e7d74;font-weight:bold;">Register on CIEL PK</a></div>`
        }
        <p style="margin-top:24px;">With appreciation,<br><strong>CIEL PK Team</strong><br><span style="font-size:13px;color:#64748b;">Community Impact Education Lab</span><br><span style="font-size:13px;color:#64748b;"><a href="mailto:${supportEmail}">${e(supportEmail)}</a> | <a href="${website}">${e(website.replace(/^https?:\/\//, ''))}</a></span></p>
      </div>
    `;
    await this.sendMailReliable({
      from,
      to,
      subject: `Thank you for your contribution to "${input.projectTitle}" — CIEL PK`,
      html,
    });
  }

  /**
   * Quick Community Impact: once CIEL PK gives final approval, the host / partner organisation gets the
   * activity's one-page flashcard (PDF) and a link to register as a Partner and see it on My Impact Wall.
   * Returns whether it was sent; never throws.
   */
  async sendQuickImpactPartnerFlashcard(input: {
    to: string;
    contactName?: string;
    opportunity: string;
    venue: string;
    date: string;
    description: string;
    hours: number;
    students: number;
    /** The address already has a partner account: invite them to sign in instead of registering. */
    existingAccount?: boolean;
    pdf: Buffer;
  }): Promise<boolean> {
    const to = String(input.to || '').trim();
    if (!to) return false;
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'CIEL <no-reply@cielpk.com>';
    const supportEmail =
      this.configService.get<string>('SUPPORT_EMAIL') || 'support@cielpk.com';
    const website = (
      this.configService.get<string>('FRONTEND_URL') || 'https://cielpk.com'
    ).replace(/\/+$/, '');
    const e = (v: string) => this.escHtmlPlain(v);
    const name = input.contactName?.trim() || 'Partner';
    const description = input.description.trim().slice(0, 600);
    const signIn = Boolean(input.existingAccount);
    // Sign in (existing partner account) or register as a Partner with the address filled in; both land on My Impact Wall.
    const registerHref = signIn
      ? this.buildFrontendLink('/login', { next: '/dashboard/partner/impact' })
      : this.buildFrontendLink('/signup', {
          role: 'ngo',
          email: to,
          next: '/dashboard/partner/impact',
        });
    const rows: [string, string][] = [
      ['Opportunity', input.opportunity],
      ['Venue', input.venue],
      ['Event date(s)', input.date],
      ['Event description', description || 'Not provided'],
      ['Hours contributed', `${input.hours} h (verified)`],
      ['Students involved', String(input.students)],
    ];
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px; color:#16313d; line-height:1.6;">
        <p>Dear ${e(name)},</p>
        <p>We&rsquo;re pleased to share the results of the approved community engagement report for your opportunity.</p>
        <h3 style="color:#0d4f87;margin-bottom:6px;">Opportunity details</h3>
        <ul style="padding-left:20px;">
          ${rows.map(([k, v]) => `<li><strong>${e(k)}:</strong> ${e(v)}</li>`).join('\n          ')}
        </ul>
        <p>Your community impact flashcard is attached, with a summary of the activity and its results. Thank you for hosting this opportunity and contributing your time and support to the students and community.</p>
        ${
          signIn
            ? `<p>Your organization already has a CIEL PK account. Sign in to see this and your other results on My Impact Wall:</p>
        <div style="text-align:center;margin:24px 0;">
          <a href="${registerHref}" style="background-color:#0d4f87;color:white;padding:12px 25px;text-decoration:none;border-radius:5px;font-weight:bold;">Open My Impact Wall</a>
        </div>`
            : `<p>To view your results and stay connected with future opportunities, please register on CIEL PK and select <strong>Partner</strong> as your account category:</p>
        <div style="text-align:center;margin:24px 0;">
          <a href="${registerHref}" style="background-color:#0d4f87;color:white;padding:12px 25px;text-decoration:none;border-radius:5px;font-weight:bold;">Register as a partner</a>
        </div>
        <p>Once registered, you can access your organization&rsquo;s results on CIEL PK.</p>`
        }
        <p style="margin-top:24px;">With appreciation,<br><strong>CIEL PK Team</strong><br><span style="font-size:13px;color:#64748b;">Community Impact Education Lab</span><br><span style="font-size:13px;color:#64748b;"><a href="mailto:${supportEmail}">${e(supportEmail)}</a> | <a href="${website}">${e(website.replace(/^https?:\/\//, ''))}</a></span></p>
      </div>
    `;
    const text = [
      `Dear ${name},`,
      '',
      'We’re pleased to share the results of the approved community engagement report for your opportunity.',
      '',
      'Opportunity details',
      ...rows.map(([k, v]) => `* ${k}: ${v}`),
      '',
      'Your community impact flashcard is attached, with a summary of the activity and its results. Thank you for hosting this opportunity and contributing your time and support to the students and community.',
      '',
      ...(signIn
        ? [
            'Your organization already has a CIEL PK account. Sign in to see this and your other results on My Impact Wall:',
            `Open My Impact Wall: ${registerHref}`,
          ]
        : [
            'To view your results and stay connected with future opportunities, please register on CIEL PK and select Partner as your account category:',
            `Register as a partner: ${registerHref}`,
            '',
            'Once registered, you can access your organization’s results on CIEL PK.',
          ]),
      '',
      'With appreciation,',
      'CIEL PK Team',
      'Community Impact Education Lab',
      `${supportEmail} | ${website}`,
    ].join('\n');
    try {
      await this.sendMailReliable({
        from,
        to,
        subject: `Your community impact flashcard: ${input.opportunity}`.slice(
          0,
          200,
        ),
        text,
        html,
        attachments: [
          {
            filename: 'CIEL-PK-Quick-Impact-Flashcard.pdf',
            content: input.pdf,
            contentType: 'application/pdf',
          },
        ],
      });
      return true;
    } catch (error) {
      this.logger.error(
        `Failed Quick Impact partner flashcard email to ${to}`,
        (error as Error)?.stack,
      );
      return false;
    }
  }
}
