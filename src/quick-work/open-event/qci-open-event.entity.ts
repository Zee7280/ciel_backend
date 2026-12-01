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

  @Column({ type: 'timestamptz', nullable: true })
  endorsedAt: Date | null;

  @Column({ type: 'uuid', nullable: true })
  endorsedByUserId: string | null;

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

  @CreateDateColumn({ type: 'timestamptz' })
  registeredAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
