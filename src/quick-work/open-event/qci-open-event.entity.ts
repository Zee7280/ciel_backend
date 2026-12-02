import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import type {
  QciOpenEventAudience,
  QciOpenEventStage,
} from './qci-open-event.util';

/** An event evidence file the lead uploaded (stored without the signed query string). */
export type QciOpenEventEvidence = {
  url: string;
  name: string;
  type: string;
  size: number;
  caption: string;
};

export type QciOpenEventHistoryEntry = {
  action: string;
  at: string;
  byUserId: string;
  note?: string;
};

/**
 * QCI open event: a student lead describes the event once; the named faculty member endorses it
 * before registration opens; students then register themselves with the join code.
 */
@Entity('qci_open_events')
export class QciOpenEvent {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 12 })
  joinCode: string;

  @Index()
  @Column({ type: 'uuid' })
  leadUserId: string;

  /** The lead's name from their CIEL profile ("Led by …" on the event card). */
  @Column({ type: 'varchar', length: 120, default: '' })
  leadName: string;

  @Index()
  @Column({ type: 'varchar', length: 16, default: 'draft' })
  stage: QciOpenEventStage;

  @Column({ type: 'varchar', length: 160, default: '' })
  title: string;

  @Column({ type: 'varchar', length: 60, default: '' })
  activityType: string;

  @Column({ type: 'varchar', length: 120, default: '' })
  activityTypeOther: string;

  /** YYYY-MM-DD (Pakistan time). */
  @Column({ type: 'varchar', length: 10, default: '' })
  eventDate: string;

  /** HH:MM, 24-hour. */
  @Column({ type: 'varchar', length: 5, default: '' })
  startTime: string;

  @Column({ type: 'varchar', length: 5, default: '' })
  endTime: string;

  @Column({ type: 'boolean', default: false })
  online: boolean;

  @Column({ type: 'varchar', length: 200, default: '' })
  location: string;

  /** "lat,lng" of the venue; check-in counts inside `radiusMeters` of it. */
  @Column({ type: 'varchar', length: 60, default: '' })
  locationPin: string;

  @Column({ type: 'int', default: 150 })
  radiusMeters: number;

  @Column({ type: 'varchar', length: 160, default: '' })
  host: string;

  @Column({ type: 'varchar', length: 120, default: '' })
  hostEmail: string;

  @Column({ type: 'jsonb', default: () => "'[]'" })
  sdgs: number[];

  @Column({ type: 'int', default: 400 })
  capacity: number;

  @Column({ type: 'varchar', length: 16, default: 'university' })
  audience: QciOpenEventAudience;

  @Column({ type: 'int', default: 0 })
  breakMinutes: number;

  @Column({ type: 'int', default: 30 })
  checkInOpensBefore: number;

  /** "15" | "30" | "60" minutes after the start, or "end". */
  @Column({ type: 'varchar', length: 8, default: '30' })
  checkInCloses: string;

  /** "any" or "30" | "15" minutes before the end. */
  @Column({ type: 'varchar', length: 8, default: 'any' })
  checkOutOpens: string;

  @Column({ type: 'int', default: 30 })
  checkOutClosesAfter: number;

  @Column({ type: 'varchar', length: 60, default: '' })
  leadStudentId: string;

  @Column({ type: 'varchar', length: 120, default: '' })
  university: string;

  @Column({ type: 'varchar', length: 120, default: '' })
  department: string;

  @Column({ type: 'varchar', length: 100, default: '' })
  facultyName: string;

  /** Lower-cased; the faculty account with this email is the only one who can endorse. */
  @Index()
  @Column({ type: 'varchar', length: 120, default: '' })
  facultyEmail: string;

  /** Faculty's note when the event was sent back to the lead. */
  @Column({ type: 'varchar', length: 400, default: '' })
  facultyNote: string;

  @Column({ type: 'timestamptz', nullable: true })
  sentAt: Date | null;

  /**
   * The faculty member's no-sign-in link in the endorsement email (48 hex). A new one is made on
   * every send, so a link from an earlier send stops working. Never leaves the server except in
   * that email.
   */
  @Column({ type: 'varchar', length: 64, default: '', select: false })
  endorseToken: string;

  @Column({ type: 'timestamptz', nullable: true })
  endorsedAt: Date | null;

  @Column({ type: 'uuid', nullable: true })
  endorsedByUserId: string | null;

  /** Phase 2: secret behind the rotating live code. Never leaves the server. */
  @Column({ type: 'varchar', length: 64, default: '', select: false })
  liveSecret: string;

  @Column({ type: 'timestamptz', nullable: true })
  liveStartedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  endedAt: Date | null;

  /* ---- phase 3: the event record, review and final approval ---- */

  /** What the group did (the lead's one description for everyone). */
  @Column({ type: 'varchar', length: 1000, default: '' })
  summary: string;

  @Column({ type: 'int', nullable: true })
  peopleTarget: number | null;

  @Column({ type: 'int', nullable: true })
  peopleReached: number | null;

  @Column({
    type: 'varchar',
    length: 40,
    default: 'Faculty, University & CIEL PK only',
  })
  visibility: string;

  @Column({ type: 'jsonb', default: () => "'[]'" })
  evidence: QciOpenEventEvidence[];

  @Column({ type: 'boolean', default: false })
  closeConsent: boolean;

  @Column({ type: 'boolean', default: false })
  closeHonest: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  submittedAt: Date | null;

  /** Why faculty sent the record back to the lead (or CIEL PK back to faculty). */
  @Column({ type: 'varchar', length: 400, default: '' })
  returnNote: string;

  /** Registration ids drawn at random for the faculty review sample. */
  @Column({ type: 'jsonb', default: () => "'[]'" })
  sample: string[];

  @Column({ type: 'timestamptz', nullable: true })
  facultyApprovedAt: Date | null;

  /** Host confirmation link token and the hash of its one-time code. Never leave the server. */
  @Column({ type: 'varchar', length: 64, default: '', select: false })
  hostToken: string;

  @Column({ type: 'varchar', length: 64, default: '', select: false })
  hostCodeHash: string;

  @Column({ type: 'timestamptz', nullable: true })
  hostCodeExpiresAt: Date | null;

  @Column({ type: 'int', default: 0 })
  hostAttempts: number;

  @Column({ type: 'timestamptz', nullable: true })
  hostConfirmedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  cielApprovedAt: Date | null;

  @Column({ type: 'uuid', nullable: true })
  cielApprovedByUserId: string | null;

  /** The approved Quick Impact Log that carries every credited student's hours. */
  @Column({ type: 'uuid', nullable: true })
  quickWorkLogId: string | null;

  @Column({ type: 'jsonb', default: () => "'[]'" })
  history: QciOpenEventHistoryEntry[];

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

/** One student's registration for an open event (the lead is registered when faculty endorses). */
@Entity('qci_open_event_registrations')
@Unique('uq_qci_open_event_registration', ['eventId', 'studentUserId'])
export class QciOpenEventRegistration {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid' })
  eventId: string;

  @Index()
  @Column({ type: 'uuid' })
  studentUserId: string;

  /** registered | cancelled */
  @Index()
  @Column({ type: 'varchar', length: 12, default: 'registered' })
  status: string;

  @Column({ type: 'boolean', default: false })
  isLead: boolean;

  @Column({ type: 'boolean', default: false })
  walkIn: boolean;

  /** Copied from the CIEL profile at registration. */
  @Column({ type: 'varchar', length: 120, default: '' })
  name: string;

  @Column({ type: 'varchar', length: 60, default: '' })
  studentId: string;

  @Column({ type: 'varchar', length: 120, default: '' })
  department: string;

  @Column({ type: 'varchar', length: 120, default: '' })
  university: string;

  @Column({ type: 'boolean', default: false })
  consent: boolean;

  /** Asked for WhatsApp reminders (sent once a WhatsApp provider is connected). */
  @Column({ type: 'boolean', default: false })
  whatsappReminders: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  cancelledAt: Date | null;

  /* ---- phase 2: attendance ---- */

  /** Appointed by the lead: shows the live code and can mark students without a phone. */
  @Column({ type: 'boolean', default: false })
  marshal: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  checkInAt: Date | null;

  /** qr (scanned the live code) | manual (marked by the lead or a marshal) | lead (ran the desk). */
  @Column({ type: 'varchar', length: 8, default: '' })
  checkInMode: string;

  /** Inside the venue radius at check-in; null for online events or before check-in. */
  @Column({ type: 'boolean', nullable: true })
  checkInGpsOk: boolean | null;

  /** Metres from the venue pin at check-in (the coordinates themselves are not stored). */
  @Column({ type: 'int', nullable: true })
  checkInDistanceM: number | null;

  @Column({ type: 'uuid', nullable: true })
  checkInByUserId: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  checkOutAt: Date | null;

  /** One-way hash of the phone install id used for the scan. */
  @Column({ type: 'varchar', length: 40, default: '' })
  deviceHash: string;

  /** The same phone scanned for another account on this event. */
  @Column({ type: 'boolean', default: false })
  sharedDevice: boolean;

  /* ---- phase 3: proof and decisions ---- */

  /** The student's one proof photo (stored URL, no signature) and caption. */
  @Column({ type: 'varchar', length: 1000, default: '' })
  proofUrl: string;

  @Column({ type: 'varchar', length: 200, default: '' })
  proofName: string;

  @Column({ type: 'varchar', length: 60, default: '' })
  proofType: string;

  @Column({ type: 'int', default: 0 })
  proofSize: number;

  @Column({ type: 'varchar', length: 160, default: '' })
  proofCaption: string;

  /** SHA-256 of the photo file (computed by the browser), to spot one photo used twice. */
  @Column({ type: 'varchar', length: 64, default: '' })
  proofHash: string;

  @Column({ type: 'timestamptz', nullable: true })
  proofAt: Date | null;

  /** The lead's decision on a flagged student: approved (cleared) | rejected | "". */
  @Column({ type: 'varchar', length: 12, default: '' })
  leadDecision: string;

  /** Leaving time the lead set where there was no check-out scan. */
  @Column({ type: 'timestamptz', nullable: true })
  adjustedOutAt: Date | null;

  @Column({ type: 'boolean', default: false })
  facultyRejected: boolean;

  /** Minutes credited at final approval (0 when not credited). */
  @Column({ type: 'int', default: 0 })
  creditedMinutes: number;

  /** Why a student who looked creditable was not credited at final approval. */
  @Column({ type: 'varchar', length: 300, default: '' })
  creditNote: string;

  @CreateDateColumn({ type: 'timestamptz' })
  registeredAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
