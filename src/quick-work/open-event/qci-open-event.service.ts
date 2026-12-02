import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes, randomInt, timingSafeEqual } from 'crypto';
import { Not, Repository } from 'typeorm';
import { User } from '../../users/entities/user.entity';
import { UserRole } from '../../users/enums/user-role.enum';
import { MailService } from '../../mail/mail.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { S3Service } from '../../common/s3.service';
import { QuickWorkService } from '../quick-work.service';
import { QuickWorkLog } from '../entities/quick-work-log.entity';
import { QuickWorkParticipant } from '../entities/quick-work-participant.entity';
import {
  QUICK_WORK_EVIDENCE_TYPES,
  QUICK_WORK_MAX_EVIDENCE_BYTES,
} from '../quick-work.util';
import {
  QciOpenEvent,
  QciOpenEventRegistration,
  type QciOpenEventEvidence,
  type QciOpenEventHistoryEntry,
} from './qci-open-event.entity';
import type {
  CheckQciOpenEventDto,
  EndorseQciOpenEventDto,
  QciDecisionsDto,
  QciPresignDto,
  QciProofDto,
  QciReviewDto,
  RegisterQciOpenEventDto,
  SaveQciOpenEventDto,
  SaveQciRecordDto,
} from './qci-open-event.dto';
import {
  QCI_CLOSE_MAX,
  QCI_FLAG,
  QCI_HOST_CODE_TTL_MS,
  QCI_HOST_MAX_ATTEMPTS,
  QCI_OPEN_EVENT_AUDIENCE_LABEL,
  attendanceFlags,
  closeRecordErrors,
  creditedWindow,
  hostCodeHash,
  personStatus,
  qciEndedStage,
  qciPreOpen,
  qciTrail,
  reviewSampleSize,
  type QciPersonStatus,
  attendanceWindows,
  checkInUnlockAt,
  clock12,
  creditedMinutes,
  deviceHash,
  distanceMeters,
  liveCodeMatches,
  liveCodeNow,
  newJoinCode,
  normalizeEmail,
  openEventErrors,
  pktInstant,
  pktMinutesOn,
  pktToday,
  registrationBlock,
  sameUniversity,
  scanWindowError,
  type QciOpenEventFields,
  type QciScanKind,
} from './qci-open-event.util';

type Viewer = { id: string };

const FACULTY_ACTIVE_STATUSES = ['active', 'approved'];

/** Fields a lead may save while the event is a draft (everything else is set by the workflow). */
const EDITABLE: ReadonlyArray<keyof SaveQciOpenEventDto> = [
  'title',
  'activityType',
  'activityTypeOther',
  'eventDate',
  'startTime',
  'endTime',
  'online',
  'location',
  'locationPin',
  'radiusMeters',
  'host',
  'hostEmail',
  'sdgs',
  'capacity',
  'audience',
  'breakMinutes',
  'checkInOpensBefore',
  'checkInCloses',
  'checkOutOpens',
  'checkOutClosesAfter',
  'leadStudentId',
  'university',
  'department',
  'facultyName',
  'facultyEmail',
];

@Injectable()
export class QciOpenEventService {
  private readonly logger = new Logger(QciOpenEventService.name);

  constructor(
    @InjectRepository(QciOpenEvent)
    private readonly eventRepo: Repository<QciOpenEvent>,
    @InjectRepository(QciOpenEventRegistration)
    private readonly regRepo: Repository<QciOpenEventRegistration>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @Optional() private readonly mailService?: MailService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly s3Service?: S3Service,
    @Optional() private readonly quickWork?: QuickWorkService,
  ) {}

  /* ---------------- lead ---------------- */

  async createDraft(viewer: Viewer, dto: SaveQciOpenEventDto) {
    const me = await this.loadUser(viewer.id);
    const event = this.eventRepo.create({
      leadUserId: me.id,
      leadName: me.name ?? '',
      stage: 'draft',
      joinCode: await this.uniqueJoinCode(),
      university: me.university ?? '',
      department: me.department ?? '',
      leadStudentId: me.registrationNumber ?? '',
      history: [this.entry('created', me.id)],
    });
    this.applyFields(event, dto);
    const saved = await this.eventRepo.save(event);
    return this.leadView(saved);
  }

  async saveDraft(viewer: Viewer, id: string, dto: SaveQciOpenEventDto) {
    const event = await this.loadAsLead(viewer, id);
    if (event.stage !== 'draft') {
      throw new BadRequestException(
        'Only a draft can be edited. Withdraw it from faculty first.',
      );
    }
    this.applyFields(event, dto);
    return this.leadView(await this.eventRepo.save(event));
  }

  async deleteDraft(viewer: Viewer, id: string) {
    const event = await this.loadAsLead(viewer, id);
    // A rejected event never opened (no registrations), so the lead may clear it away too.
    if (event.stage !== 'draft' && event.stage !== 'rejected') {
      throw new BadRequestException(
        'Only a draft or an event faculty did not endorse can be deleted.',
      );
    }
    await this.eventRepo.delete({ id: event.id });
    return { deleted: true };
  }

  async sendToFaculty(viewer: Viewer, id: string) {
    const event = await this.loadAsLead(viewer, id);
    if (event.stage !== 'draft') {
      throw new BadRequestException('This event has already been sent.');
    }
    const me = await this.loadUser(viewer.id);
    const errors = openEventErrors(this.fields(event), pktToday(), me.email);
    if (errors.length) {
      throw new BadRequestException({ message: errors[0], errors });
    }
    const faculty = await this.facultyAccountFor(event.facultyEmail);
    if (!faculty) {
      throw new BadRequestException(
        'This faculty email has no active CIEL PK faculty account. Ask them to sign up, or use their CIEL PK email.',
      );
    }
    event.stage = 'endorse';
    event.leadName = me.name ?? event.leadName;
    event.sentAt = new Date();
    event.facultyNote = '';
    // A fresh no-sign-in link on every send: a link from an earlier send stops working.
    const endorseToken = randomBytes(24).toString('hex');
    event.endorseToken = endorseToken;
    event.history = [...(event.history ?? []), this.entry('sent', me.id)];
    const saved = await this.eventRepo.save(event);
    await this.notify(
      faculty.id,
      'Open event to endorse',
      `${me.name || 'A student'} asked you to endorse "${saved.title}" before registration opens.`,
    );
    // Awaited: on Vercel the function can stop once the response is sent, so a
    // fire-and-forget email or notification may never leave. Both calls catch their own errors.
    await this.mailService
      ?.sendQciOpenEventEndorsementRequest({
        to: saved.facultyEmail,
        facultyName: saved.facultyName,
        leadName: me.name || 'A student',
        eventId: saved.id,
        title: saved.title,
        eventDate: saved.eventDate,
        startTime: saved.startTime,
        endTime: saved.endTime,
        location: saved.online ? 'Online event' : saved.location,
        capacity: saved.capacity,
        token: endorseToken,
      })
      .catch((e: Error) =>
        this.logger.warn(`Open-event endorsement email failed: ${e.message}`),
      );
    return this.leadView(saved);
  }

  async withdraw(viewer: Viewer, id: string) {
    const event = await this.loadAsLead(viewer, id);
    if (event.stage !== 'endorse') {
      throw new BadRequestException(
        'Only an event waiting for endorsement can be withdrawn.',
      );
    }
    const moved = await this.moveStage(
      event.id,
      'endorse',
      { stage: 'draft' },
      this.entry('withdrawn', viewer.id),
    );
    if (!moved) {
      throw new ConflictException(
        'Faculty has just acted on this event. Refresh to see its status.',
      );
    }
    return this.leadView(await this.loadEvent(event.id));
  }

  /** Events the student leads, and events they registered for. */
  async listMine(viewer: Viewer) {
    const [leading, regs] = await Promise.all([
      this.eventRepo.find({
        where: { leadUserId: viewer.id },
        order: { updatedAt: 'DESC' },
        take: 100,
      }),
      this.regRepo.find({
        where: {
          studentUserId: viewer.id,
          status: 'registered',
          isLead: false,
        },
        order: { registeredAt: 'DESC' },
        take: 100,
      }),
    ]);
    const joinedEvents = regs.length
      ? await this.eventRepo.findByIds(regs.map((r) => r.eventId))
      : [];
    const counts = await this.registeredCounts([
      ...leading.map((e) => e.id),
      ...joinedEvents.map((e) => e.id),
    ]);
    const card = (e: QciOpenEvent) => ({
      id: e.id,
      title: e.title,
      stage: e.stage,
      eventDate: e.eventDate,
      startTime: e.startTime,
      endTime: e.endTime,
      location: e.online ? 'Online event' : e.location,
      joinCode: qciPreOpen(e.stage) ? null : e.joinCode,
      capacity: e.capacity,
      registered: counts.get(e.id) ?? 0,
    });
    return {
      leading: leading.map(card),
      registered: joinedEvents.map(card),
    };
  }

  /** The lead's page, or a registered student's pass view of the same event. */
  async getForStudent(viewer: Viewer, id: string) {
    const event = await this.loadEvent(id);
    if (event.leadUserId === viewer.id) return this.leadView(event);
    const reg = await this.regRepo.findOne({
      where: { eventId: event.id, studentUserId: viewer.id },
    });
    if (!reg || qciPreOpen(event.stage)) {
      throw new ForbiddenException('You do not have access to this event.');
    }
    return this.joinView(event, viewer.id);
  }

  /* ---------------- faculty ---------------- */

  async listForFaculty(viewer: Viewer) {
    const email = await this.viewerEmail(viewer);
    const events = await this.eventRepo.find({
      where: { facultyEmail: email },
      order: { updatedAt: 'DESC' },
      take: 200,
    });
    const visible = events.filter((e) => e.stage !== 'draft');
    const counts = await this.registeredCounts(visible.map((e) => e.id));
    return visible.map((e) => ({
      id: e.id,
      title: e.title,
      stage: e.stage,
      eventDate: e.eventDate,
      startTime: e.startTime,
      endTime: e.endTime,
      location: e.online ? 'Online event' : e.location,
      department: e.department,
      capacity: e.capacity,
      registered: counts.get(e.id) ?? 0,
      sentAt: e.sentAt,
    }));
  }

  async countPendingForFaculty(viewer: Viewer) {
    const email = await this.viewerEmail(viewer);
    return this.eventRepo.count({
      where: [
        { facultyEmail: email, stage: 'endorse' },
        { facultyEmail: email, stage: 'faculty' },
      ],
    });
  }

  async getForFaculty(viewer: Viewer, id: string) {
    // A draft the faculty member already saw (sent back, or withdrawn by the lead) still opens,
    // as "No request yet"; a draft never sent to them stays hidden.
    const event = await this.loadAsFaculty(viewer, id, { sentDraft: true });
    return this.facultyView(event);
  }

  async endorse(viewer: Viewer, id: string, dto: EndorseQciOpenEventDto) {
    const event = await this.loadAsFaculty(viewer, id);
    await this.decideEndorsement(event, viewer.id, dto);
    return this.facultyView(await this.loadEvent(event.id));
  }

  /* ---------------- faculty: the no-sign-in link in the endorsement email ---------------- */

  /**
   * The email link (48-hex token): the coordinating faculty member reads the event and endorses it,
   * asks for changes, or rejects it without signing in. Once decided, the link only says what
   * happened (no event details), like the host link.
   */
  async endorseLinkView(token: string) {
    const event = await this.loadByEndorseToken(token);
    if (event.stage !== 'endorse') {
      const last = [...(event.history ?? [])]
        .reverse()
        .find((h) =>
          ['endorsed', 'returned', 'rejected', 'withdrawn'].includes(h.action),
        );
      const outcome =
        event.stage === 'rejected'
          ? 'rejected'
          : event.stage === 'draft'
            ? last?.action === 'returned'
              ? 'returned'
              : 'withdrawn'
            : 'endorsed';
      return {
        stage: event.stage,
        outcome,
        title: event.title,
        eventDate: event.eventDate,
        facultyName: event.facultyName,
        note:
          outcome === 'returned' || outcome === 'rejected'
            ? event.facultyNote
            : '',
        event: null,
      };
    }
    return {
      stage: event.stage,
      outcome: null,
      title: event.title,
      eventDate: event.eventDate,
      facultyName: event.facultyName,
      note: '',
      event: this.publicEvent(event, { includeJoin: false }),
    };
  }

  async endorseLinkDecide(token: string, dto: EndorseQciOpenEventDto) {
    const event = await this.loadByEndorseToken(token);
    if (event.stage !== 'endorse') {
      throw new BadRequestException(
        'This event is not waiting for endorsement any more.',
      );
    }
    // The link acts as the faculty account the event was sent to (still checked as active).
    const faculty = await this.facultyAccountFor(event.facultyEmail);
    if (!faculty) {
      throw new ForbiddenException(
        'This faculty account is no longer active on CIEL PK.',
      );
    }
    await this.decideEndorsement(event, faculty.id, dto);
    return this.endorseLinkView(token);
  }

  /** Endorse, ask for changes (back to a draft), or reject (final). Shared by the dashboard and the email link. */
  private async decideEndorsement(
    event: QciOpenEvent,
    actorId: string,
    dto: EndorseQciOpenEventDto,
  ) {
    if (event.stage !== 'endorse') {
      throw new BadRequestException(
        'This event is not waiting for endorsement.',
      );
    }
    const note = String(dto.note ?? '').trim();
    if (dto.action === 'return' || dto.action === 'reject') {
      const reject = dto.action === 'reject';
      if (!note) {
        throw new BadRequestException(
          reject
            ? 'Add a short reason so the lead knows why.'
            : 'Add a short note so the lead knows what to change.',
        );
      }
      const moved = await this.moveStage(
        event.id,
        'endorse',
        {
          stage: reject ? 'rejected' : 'draft',
          facultyNote: note.slice(0, 400),
        },
        this.entry(reject ? 'rejected' : 'returned', actorId, note),
      );
      if (!moved) {
        throw new ConflictException(
          'This event was changed at the same time. Refresh and try again.',
        );
      }
      await this.notify(
        event.leadUserId,
        reject ? 'Open event not endorsed' : 'Open event sent back',
        reject
          ? `${event.facultyName || 'Faculty'} did not endorse "${event.title}": ${note}`
          : `${event.facultyName || 'Faculty'} sent "${event.title}" back: ${note}`,
      );
      return;
    }
    if (event.eventDate && event.eventDate < pktToday()) {
      throw new BadRequestException(
        'The event date has passed. Send it back so the lead can choose a new date.',
      );
    }
    // Conditional update: two faculty tabs endorsing at once register the lead only once, and a
    // withdraw or send-back at the same moment cannot be overwritten.
    const moved = await this.moveStage(
      event.id,
      'endorse',
      {
        stage: 'open',
        endorsedAt: new Date(),
        endorsedByUserId: actorId,
        facultyNote: '',
      },
      this.entry('endorsed', actorId, note || undefined),
    );
    if (!moved) {
      throw new ConflictException(
        'This event was changed at the same time. Refresh and try again.',
      );
    }
    const lead = await this.loadUser(event.leadUserId);
    await this.upsertRegistration(event.id, lead, {
      isLead: true,
      consent: true,
    });
    await this.notify(
      event.leadUserId,
      'Registration is open',
      `${event.facultyName || 'Faculty'} endorsed "${event.title}". Share the join link with students.`,
    );
  }

  /* ---------------- students: join and register ---------------- */

  async joinPreview(viewer: Viewer, rawCode: string) {
    const event = await this.loadByCode(rawCode);
    if (event.stage === 'draft') {
      throw new NotFoundException('This join link is not active yet.');
    }
    if (event.stage === 'rejected') {
      throw new NotFoundException(
        'Faculty did not endorse this event, so it is not open for registration.',
      );
    }
    return this.joinView(event, viewer.id);
  }

  async register(
    viewer: Viewer,
    rawCode: string,
    dto: RegisterQciOpenEventDto,
  ) {
    const event = await this.loadByCode(rawCode);
    if (event.leadUserId === viewer.id) {
      throw new BadRequestException(
        'You lead this event, so you are already on the roster.',
      );
    }
    if (dto.consent !== true) {
      throw new BadRequestException(
        'Agree to the attendance recording and photo proof to register.',
      );
    }
    const me = await this.loadUser(viewer.id);
    const existing = await this.regRepo.findOne({
      where: { eventId: event.id, studentUserId: me.id },
    });
    if (existing?.status === 'registered') return this.joinView(event, me.id);
    if (existing?.status === 'removed') {
      throw new BadRequestException(
        'The activity lead removed you from this event.',
      );
    }
    await this.regRepo.manager.transaction(async (em) => {
      // One registration at a time per event: locking the event row serialises the capacity check,
      // so a rush can neither overfill the event nor turn everyone away from the last seat.
      const rows = await em.query<
        Array<{ stage: QciOpenEvent['stage']; capacity: number }>
      >(
        'SELECT "stage", "capacity" FROM "qci_open_events" WHERE "id" = $1 FOR UPDATE',
        [event.id],
      );
      const current = rows[0];
      if (!current) throw new NotFoundException('Event not found.');
      const regs = em.getRepository(QciOpenEventRegistration);
      const registered = await regs.count({
        where: { eventId: event.id, status: 'registered' },
      });
      const block = registrationBlock({
        stage: current.stage,
        eventDate: event.eventDate,
        endTime: event.endTime,
        capacity: Number(current.capacity),
        registered,
        audience: event.audience,
        eventUniversity: event.university,
        studentUniversity: me.university ?? '',
        now: Date.now(),
      });
      if (block) throw new BadRequestException(block);
      await this.upsertRegistration(
        event.id,
        me,
        { consent: true, whatsappReminders: dto.whatsappReminders === true },
        regs,
      );
    });
    await this.notify(
      me.id,
      'You are registered',
      `You are registered for "${event.title}" on ${event.eventDate}. Scan the live code when you arrive.`,
    );
    return this.joinView(event, me.id);
  }

  async cancelRegistration(viewer: Viewer, id: string) {
    const event = await this.loadEvent(id);
    if (event.stage !== 'open') {
      throw new BadRequestException(
        'Registrations can be cancelled only before check-in starts.',
      );
    }
    const reg = await this.regRepo.findOne({
      where: { eventId: event.id, studentUserId: viewer.id },
    });
    if (!reg || reg.status !== 'registered') {
      throw new BadRequestException('You are not registered for this event.');
    }
    if (reg.isLead) {
      throw new BadRequestException('The activity lead stays on the roster.');
    }
    await this.regRepo.update(
      { id: reg.id, status: 'registered' },
      { status: 'cancelled', cancelledAt: new Date() },
    );
    return this.joinView(event, viewer.id);
  }

  /* ---------------- phase 2: live check-in ---------------- */

  /** The lead starts check-in (unlocks when check-in opens on the event day). The lead is present. */
  async startCheckin(viewer: Viewer, id: string) {
    const event = await this.loadAsLead(viewer, id);
    if (event.stage !== 'open') {
      throw new BadRequestException(
        'Check-in can start only while registration is open.',
      );
    }
    const fields = this.fields(event);
    const w = attendanceWindows(fields);
    const unlock = checkInUnlockAt(fields);
    const now = Date.now();
    if (!w || !Number.isFinite(unlock)) {
      throw new BadRequestException('This event has no valid time window.');
    }
    if (now < unlock) {
      throw new BadRequestException(
        `Check-in can start from ${clock12(w.inOpen)} on the event day.`,
      );
    }
    const outClose = pktInstant(event.eventDate, '00:00') + w.outClose * 60000;
    if (now > outClose) {
      throw new BadRequestException(
        'The check-out window for this event has already closed.',
      );
    }
    const moved = await this.moveStage(
      event.id,
      'open',
      {
        stage: 'live',
        liveSecret: randomBytes(32).toString('hex'),
        liveStartedAt: new Date(now),
      },
      this.entry('checkin-started', viewer.id),
    );
    if (!moved) {
      throw new ConflictException(
        'This event was changed at the same time. Refresh and try again.',
      );
    }
    await this.regRepo
      .createQueryBuilder()
      .update(QciOpenEventRegistration)
      .set({
        checkInAt: new Date(now),
        checkInMode: 'lead',
        checkInByUserId: viewer.id,
      })
      .where('"eventId" = :e', { e: event.id })
      .andWhere('"studentUserId" = :u', { u: event.leadUserId })
      .andWhere('status = :s', { s: 'registered' })
      .andWhere('"checkInAt" IS NULL')
      .execute();
    return this.leadView(await this.loadEvent(event.id));
  }

  /** The current live code for the desk screen (lead or a marshal, while check-in is live). */
  async liveCode(viewer: Viewer, id: string) {
    const event = await this.loadEvent(id);
    await this.assertDesk(viewer, event);
    if (event.stage !== 'live') {
      throw new BadRequestException('Check-in is not live.');
    }
    const { code, secondsLeft } = liveCodeNow(
      await this.secretOf(event.id),
      Date.now(),
    );
    return { code, secondsLeft, periodSeconds: 30, eventId: event.id };
  }

  /** A student's scan: check in or out with the live code; a walk-in registers in the same step. */
  async check(viewer: Viewer, id: string, dto: CheckQciOpenEventDto) {
    const event = await this.loadEvent(id);
    if (qciPreOpen(event.stage) || event.stage === 'open') {
      throw new BadRequestException('Check-in has not started yet.');
    }
    if (event.stage !== 'live') {
      throw new BadRequestException(
        'This event has ended. Scans are no longer accepted.',
      );
    }
    const kind: QciScanKind = dto.kind === 'out' ? 'out' : 'in';
    const now = Date.now();
    if (!liveCodeMatches(await this.secretOf(event.id), dto.code, now)) {
      throw new BadRequestException(
        'This code has expired. Scan the live code again.',
      );
    }
    const fields = this.fields(event);
    const windowError = scanWindowError(fields, kind, now);
    if (windowError) throw new BadRequestException(windowError);

    let reg = await this.regRepo.findOne({
      where: { eventId: event.id, studentUserId: viewer.id },
    });
    let walkedIn = false;
    if (!reg || reg.status !== 'registered') {
      if (kind === 'out') {
        throw new BadRequestException('You are not checked in for this event.');
      }
      if (reg?.status === 'removed') {
        throw new BadRequestException(
          'The activity lead removed you from this event.',
        );
      }
      if (dto.consent !== true) {
        throw new BadRequestException({
          message:
            'You are not registered for this event. Register here as a walk-in.',
          code: 'NOT_REGISTERED',
        });
      }
      await this.registerWalkIn(event, viewer.id, dto.whatsappReminders);
      walkedIn = true;
      reg = await this.regRepo.findOne({
        where: { eventId: event.id, studentUserId: viewer.id },
      });
      if (!reg) throw new NotFoundException('Registration not found.');
    }

    const hash = deviceHash(dto.deviceId ?? '');
    const shared = hash
      ? await this.markSharedDevice(event.id, reg, hash)
      : false;
    if (kind === 'in') {
      if (!reg.checkInAt) {
        let gpsOk: boolean | null = null;
        let distance: number | null = null;
        if (!event.online) {
          distance =
            dto.lat == null || dto.lng == null
              ? null
              : distanceMeters(event.locationPin, dto.lat, dto.lng);
          gpsOk = distance != null && distance <= event.radiusMeters;
        }
        await this.regRepo
          .createQueryBuilder()
          .update(QciOpenEventRegistration)
          .set({
            checkInAt: new Date(now),
            checkInMode: 'qr',
            checkInGpsOk: gpsOk,
            checkInDistanceM: distance,
            checkInByUserId: viewer.id,
            ...(hash ? { deviceHash: hash } : {}),
            ...(shared ? { sharedDevice: true } : {}),
          })
          .where('id = :id', { id: reg.id })
          .andWhere('"checkInAt" IS NULL')
          .execute();
      }
    } else {
      if (!reg.checkInAt) {
        throw new BadRequestException(
          'Check in first. Scan the live code when you arrive.',
        );
      }
      if (!reg.checkOutAt) {
        await this.regRepo
          .createQueryBuilder()
          .update(QciOpenEventRegistration)
          .set({
            checkOutAt: new Date(now),
            ...(hash && !reg.deviceHash ? { deviceHash: hash } : {}),
            ...(shared ? { sharedDevice: true } : {}),
          })
          .where('id = :id', { id: reg.id })
          .andWhere('"checkOutAt" IS NULL')
          .execute();
      }
    }
    const fresh = await this.regRepo.findOne({ where: { id: reg.id } });
    if (!fresh) throw new NotFoundException('Registration not found.');
    const at = kind === 'in' ? fresh.checkInAt : fresh.checkOutAt;
    const me = await this.userRepo.findOne({
      where: { id: viewer.id },
      select: ['id', 'name', 'registrationNumber'],
    });
    const checks: Array<{ ok: boolean; label: string }> = [
      {
        ok: true,
        label: `${event.online ? 'Live session code' : 'Live QR code'} matched. It changes every 30 seconds.`,
      },
      {
        ok: true,
        label: `Signed in as ${me?.name || fresh.name}, ${me?.registrationNumber || fresh.studentId || 'student ID not set'}`,
      },
    ];
    if (!event.online) {
      checks.push(
        fresh.checkInGpsOk
          ? {
              ok: true,
              label: `Location confirmed inside ${event.radiusMeters} m of the venue pin.`,
            }
          : fresh.checkInDistanceM == null
            ? {
                ok: false,
                label:
                  'Location was not shared. Recorded and flagged for the lead.',
              }
            : {
                ok: false,
                label: `Location is outside the ${event.radiusMeters} m venue radius. Recorded and flagged for the lead.`,
              },
      );
    }
    checks.push(
      fresh.sharedDevice
        ? {
            ok: false,
            label:
              'This phone was also used for another account. Recorded and flagged for the lead.',
          }
        : { ok: true, label: 'This phone is linked to your account only.' },
    );
    checks.push({
      ok: true,
      label: `Time stamped by the server: ${at ? clock12(pktMinutesOn(event.eventDate, at.getTime())) : ''}`,
    });
    if (fresh.walkIn && kind === 'in') {
      checks.push({
        ok: false,
        label:
          'Registered at the venue: recorded as a walk-in for the lead to review.',
      });
    }
    return {
      kind,
      at,
      walkIn: walkedIn,
      checks,
      view: await this.joinView(event, viewer.id),
    };
  }

  /** Lead or marshal: mark a registered student present (no phone or no signal). Flagged. */
  async markPresent(viewer: Viewer, id: string, regId: string) {
    const event = await this.loadEvent(id);
    await this.assertDesk(viewer, event);
    if (event.stage !== 'live') {
      throw new BadRequestException('Check-in is not live.');
    }
    const windowError = scanWindowError(this.fields(event), 'in', Date.now());
    if (windowError) throw new BadRequestException(windowError);
    const reg = await this.regRepo.findOne({
      where: { id: regId, eventId: event.id, status: 'registered' },
    });
    if (!reg) throw new NotFoundException('This student is not registered.');
    if (!reg.checkInAt) {
      await this.regRepo
        .createQueryBuilder()
        .update(QciOpenEventRegistration)
        .set({
          checkInAt: new Date(),
          checkInMode: 'manual',
          checkInByUserId: viewer.id,
        })
        .where('id = :id', { id: reg.id })
        .andWhere('"checkInAt" IS NULL')
        .execute();
    }
    return this.deskView(event, viewer.id);
  }

  /** Lead: appoint or remove a marshal (registration open or check-in live). */
  async setMarshal(viewer: Viewer, id: string, regId: string, on: boolean) {
    const event = await this.loadAsLead(viewer, id);
    if (event.stage !== 'open' && event.stage !== 'live') {
      throw new BadRequestException(
        'Marshals can be changed before or during check-in only.',
      );
    }
    const reg = await this.regRepo.findOne({
      where: { id: regId, eventId: event.id, status: 'registered' },
    });
    if (!reg) throw new NotFoundException('This student is not registered.');
    if (reg.isLead) {
      throw new BadRequestException('The activity lead runs the desk already.');
    }
    if (reg.marshal !== on) {
      await this.regRepo.update({ id: reg.id }, { marshal: on });
      if (on) {
        await this.notify(
          reg.studentUserId,
          'You are a marshal',
          `${event.leadName || 'The activity lead'} made you a marshal for "${event.title}". On the day you can show the live code and mark students who have no phone.`,
        );
      }
    }
    return this.leadView(event);
  }

  /** Lead, during the event: give everyone 15 more minutes to check out (design). */
  async extendCheckout(viewer: Viewer, id: string) {
    const event = await this.loadAsLead(viewer, id);
    if (event.stage !== 'live') {
      throw new BadRequestException(
        'Check-out can be extended only during the event.',
      );
    }
    const next = Number(event.checkOutClosesAfter) + 15;
    const w = attendanceWindows({
      ...this.fields(event),
      checkOutClosesAfter: next,
    });
    if (!w || next > 240 || w.outClose >= 24 * 60) {
      throw new BadRequestException(
        'Check-out cannot stay open any longer for this event.',
      );
    }
    const moved = await this.moveStage(
      event.id,
      'live',
      { checkOutClosesAfter: next },
      this.entry('checkout-extended', viewer.id, clock12(w.outClose)),
    );
    if (!moved) throw this.raced();
    return this.leadView(await this.loadEvent(event.id));
  }

  /** Lead: take someone off the roster before check-in starts. */
  async removeRegistration(viewer: Viewer, id: string, regId: string) {
    const event = await this.loadAsLead(viewer, id);
    if (event.stage !== 'open') {
      throw new BadRequestException(
        'Students can be removed only before check-in starts.',
      );
    }
    const reg = await this.regRepo.findOne({
      where: { id: regId, eventId: event.id, status: 'registered' },
    });
    if (!reg) throw new NotFoundException('This student is not registered.');
    if (reg.isLead) {
      throw new BadRequestException('The activity lead stays on the roster.');
    }
    // 'removed' (not 'cancelled'): the student cannot register again or walk in on the day.
    await this.regRepo.update(
      { id: reg.id, status: 'registered' },
      { status: 'removed', cancelledAt: new Date(), marshal: false },
    );
    await this.notify(
      reg.studentUserId,
      'Removed from an open event',
      `${event.leadName || 'The activity lead'} removed you from "${event.title}".`,
    );
    return this.leadView(event);
  }

  /** Lead: end the event. Scans stop; the proof window opens. The lead's own check-out is now. */
  async endEvent(viewer: Viewer, id: string) {
    const event = await this.loadAsLead(viewer, id);
    if (event.stage !== 'live') {
      throw new BadRequestException('Only a live event can be ended.');
    }
    const now = new Date();
    const moved = await this.moveStage(
      event.id,
      'live',
      { stage: 'proof', endedAt: now },
      this.entry('ended', viewer.id),
    );
    if (!moved) {
      throw new ConflictException(
        'This event was changed at the same time. Refresh and try again.',
      );
    }
    await this.regRepo
      .createQueryBuilder()
      .update(QciOpenEventRegistration)
      .set({ checkOutAt: now })
      .where('"eventId" = :e', { e: event.id })
      .andWhere('"studentUserId" = :u', { u: event.leadUserId })
      .andWhere('"checkInAt" IS NOT NULL')
      .andWhere('"checkOutAt" IS NULL')
      .execute();
    return this.leadView(await this.loadEvent(event.id));
  }

  /* ---------------- phase 3: the event record ---------------- */

  /** Lead: autosave the record (description, reach, visibility, event evidence, declarations). */
  async saveRecord(viewer: Viewer, id: string, dto: SaveQciRecordDto) {
    const event = await this.loadAsLead(viewer, id);
    if (event.stage !== 'proof') {
      throw new BadRequestException(
        'The event record can be edited only while the proof window is open.',
      );
    }
    const patch: Partial<QciOpenEvent> = {};
    if (dto.summary !== undefined) {
      patch.summary = dto.summary.trim().slice(0, QCI_CLOSE_MAX.summary);
    }
    if (dto.peopleTarget !== undefined) patch.peopleTarget = dto.peopleTarget;
    if (dto.peopleReached !== undefined) {
      patch.peopleReached = dto.peopleReached;
    }
    if (dto.visibility !== undefined) patch.visibility = dto.visibility;
    if (dto.consent !== undefined) patch.closeConsent = dto.consent === true;
    if (dto.honest !== undefined) patch.closeHonest = dto.honest === true;
    if (dto.evidence !== undefined) {
      const prefix = `qci-open-events/${event.id}/lead/`;
      patch.evidence = dto.evidence.map((e): QciOpenEventEvidence => {
        const url = e.url.split(/[?#]/)[0];
        const key = this.s3Service?.keyFromPublicUrl(url) ?? null;
        if (!key || !key.startsWith(prefix)) {
          throw new BadRequestException(
            `Upload ${e.name || 'each evidence file'} again from this page.`,
          );
        }
        return {
          url,
          name: e.name.trim().slice(0, 200),
          type: e.type,
          size: e.size,
          caption: e.caption.trim().slice(0, QCI_CLOSE_MAX.caption),
        };
      });
    }
    if (Object.keys(patch).length) {
      await this.eventRepo.update({ id: event.id }, patch);
    }
    return this.leadView(await this.loadEvent(event.id));
  }

  /** Lead: upload URL for one event evidence file. */
  async presignRecordEvidence(viewer: Viewer, id: string, dto: QciPresignDto) {
    const event = await this.loadAsLead(viewer, id);
    if (event.stage !== 'proof') {
      throw new BadRequestException(
        'Evidence can be added only while the proof window is open.',
      );
    }
    return this.presign(`qci-open-events/${event.id}/lead`, dto, false);
  }

  /** Lead: clear or reject flagged students, and set the leaving time where check-out is missing. */
  async decide(viewer: Viewer, id: string, dto: QciDecisionsDto) {
    const event = await this.loadAsLead(viewer, id);
    if (event.stage !== 'proof') {
      throw new BadRequestException(
        'Decisions can be made only while the proof window is open.',
      );
    }
    const regs = await this.regRepo.find({
      where: { eventId: event.id, status: 'registered' },
    });
    const byId = new Map(regs.map((r) => [r.id, r]));
    const w = attendanceWindows(this.fields(event));
    const outClose = w
      ? pktInstant(event.eventDate, '00:00') + w.outClose * 60000
      : Number.NaN;
    const changed: Array<{
      id: string;
      adjustedOutAt: Date | null;
      leadDecision: string;
    }> = [];
    for (const item of dto.items ?? []) {
      const r = byId.get(item.regId);
      if (!r || r.isLead || !r.checkInAt) {
        throw new BadRequestException(
          'One of these students is not on the record.',
        );
      }
      if (item.leftAt !== undefined && !r.checkOutAt) {
        if (!item.leftAt) {
          r.adjustedOutAt = null;
        } else {
          const at = pktInstant(event.eventDate, item.leftAt);
          if (!Number.isFinite(at) || at <= r.checkInAt.getTime()) {
            throw new BadRequestException(
              `${r.name}: the leaving time must be after they checked in.`,
            );
          }
          if (Number.isFinite(outClose) && at > outClose) {
            throw new BadRequestException(
              `${r.name}: the leaving time must be inside the check-out window.`,
            );
          }
          r.adjustedOutAt = new Date(at);
        }
      }
      if (item.decision === 'approved') {
        const out = r.checkOutAt ?? r.adjustedOutAt;
        if (!out || out.getTime() <= r.checkInAt.getTime()) {
          throw new BadRequestException(`Set the time ${r.name} left first.`);
        }
      }
      r.leadDecision = item.decision;
      changed.push({
        id: r.id,
        adjustedOutAt: r.adjustedOutAt ?? null,
        leadDecision: r.leadDecision,
      });
    }
    // Only the lead's columns are written, so a proof saved at the same moment is never undone.
    for (const c of changed) {
      await this.regRepo.update(
        { id: c.id },
        { adjustedOutAt: c.adjustedOutAt, leadDecision: c.leadDecision },
      );
    }
    return this.leadView(await this.loadEvent(event.id));
  }

  /** Lead: submit the record to faculty, with a random sample of auto-verified students. */
  async submitRecord(viewer: Viewer, id: string) {
    const event = await this.loadAsLead(viewer, id);
    if (event.stage !== 'proof') {
      throw new BadRequestException('The record has already been submitted.');
    }
    const rows = await this.roster(event);
    const errors = closeRecordErrors({
      summary: event.summary ?? '',
      evidenceCount: (event.evidence ?? []).length,
      evidenceWithoutCaption: (event.evidence ?? []).filter(
        (e) => !e.caption?.trim(),
      ).length,
      peopleReached: event.peopleReached,
      peopleTarget: event.peopleTarget,
      flaggedWaiting: rows.filter((r) => r.status === 'flagged').length,
      consent: event.closeConsent,
      honest: event.closeHonest,
    });
    if (errors.length) {
      throw new BadRequestException({ message: errors[0], errors });
    }
    const auto = rows
      .filter((r) => !r.isLead && r.status === 'verified')
      .map((r) => r.id);
    for (let i = auto.length - 1; i > 0; i -= 1) {
      const j = randomInt(i + 1);
      [auto[i], auto[j]] = [auto[j], auto[i]];
    }
    const sample = auto.slice(0, reviewSampleSize(auto.length));
    const moved = await this.moveStage(
      event.id,
      'proof',
      { stage: 'faculty', submittedAt: new Date(), sample, returnNote: '' },
      this.entry('record-submitted', viewer.id),
    );
    if (!moved) {
      throw new ConflictException(
        'This event was changed at the same time. Refresh and try again.',
      );
    }
    const faculty = await this.facultyAccountFor(event.facultyEmail);
    const exceptions = rows.filter(
      (r) => !r.isLead && r.flags.length && r.leadDecision && r.hasProof,
    ).length;
    if (faculty) {
      await this.notify(
        faculty.id,
        'Open event record to review',
        `${event.leadName || 'The activity lead'} submitted the record of "${event.title}". Review the exceptions and a random sample.`,
      );
    }
    await this.mailService
      ?.sendQciOpenEventRecordReady({
        to: event.facultyEmail,
        facultyName: event.facultyName,
        leadName: event.leadName || 'The activity lead',
        eventId: event.id,
        title: event.title,
        eventDate: event.eventDate,
        attended: rows.filter((r) => r.checkInAt).length,
        exceptions,
        sample: sample.length,
      })
      .catch((e: Error) =>
        this.logger.warn(`Open-event record email failed: ${e.message}`),
      );
    return this.leadView(await this.loadEvent(event.id));
  }

  /* ---------------- phase 3: student proof ---------------- */

  async presignProof(viewer: Viewer, id: string, dto: QciPresignDto) {
    const { event } = await this.loadForProof(viewer, id);
    return this.presign(
      `qci-open-events/${event.id}/proof/${viewer.id}`,
      dto,
      true,
    );
  }

  /** Student: one photo and a one-line caption (replacing it resets the lead's decision). */
  async saveProof(viewer: Viewer, id: string, dto: QciProofDto) {
    const { event, reg } = await this.loadForProof(viewer, id);
    const url = dto.url.split(/[?#]/)[0];
    const key = this.s3Service?.keyFromPublicUrl(url) ?? null;
    if (
      !key ||
      !key.startsWith(`qci-open-events/${event.id}/proof/${viewer.id}/`)
    ) {
      throw new BadRequestException('Upload your photo again from this page.');
    }
    if (!dto.type.startsWith('image/')) {
      throw new BadRequestException('Your proof must be a photo.');
    }
    const caption = dto.caption.trim().slice(0, QCI_CLOSE_MAX.caption);
    if (!caption) throw new BadRequestException('Add a one-line caption.');
    if (dto.honest !== true) {
      throw new BadRequestException('Tick the declaration to submit.');
    }
    await this.regRepo.update(
      { id: reg.id },
      {
        proofUrl: url,
        proofName: dto.name.trim().slice(0, 200),
        proofType: dto.type.slice(0, 60),
        proofSize: dto.size,
        proofCaption: caption,
        proofHash: dto.sha256 ?? '',
        proofAt: new Date(),
        // A new photo asks the lead to look again, but never undoes a rejection.
        leadDecision: reg.leadDecision === 'rejected' ? 'rejected' : '',
      },
    );
    return this.joinView(event, viewer.id);
  }

  /* ---------------- phase 3: faculty review ---------------- */

  /** Faculty: reject (or undo) one student from the exceptions or the sample. */
  async facultyReject(viewer: Viewer, id: string, regId: string, on: boolean) {
    const event = await this.loadAsFaculty(viewer, id);
    if (event.stage !== 'faculty') {
      throw new BadRequestException('This record is not with you for review.');
    }
    const reg = await this.regRepo.findOne({
      where: { id: regId, eventId: event.id, status: 'registered' },
    });
    if (!reg || !reg.checkInAt) {
      throw new NotFoundException('This student is not on the record.');
    }
    if (reg.facultyRejected !== on) {
      await this.regRepo.update({ id: reg.id }, { facultyRejected: on });
    }
    return this.facultyView(await this.loadEvent(event.id));
  }

  /** Faculty: approve the record (on to the host, or CIEL PK), or send it back to the lead. */
  async facultyReview(viewer: Viewer, id: string, dto: QciReviewDto) {
    const event = await this.loadAsFaculty(viewer, id);
    if (event.stage !== 'faculty') {
      throw new BadRequestException('This record is not with you for review.');
    }
    const note = String(dto.note ?? '')
      .trim()
      .slice(0, QCI_CLOSE_MAX.note);
    if (dto.action === 'return') {
      if (!note) {
        throw new BadRequestException(
          'Add a short note so the lead knows what to fix.',
        );
      }
      const moved = await this.moveStage(
        event.id,
        'faculty',
        { stage: 'proof', returnNote: note, sample: [] },
        this.entry('record-returned', viewer.id, note),
      );
      if (!moved) throw this.raced();
      await this.notify(
        event.leadUserId,
        'Event record sent back',
        `${event.facultyName || 'Faculty'} sent the record of "${event.title}" back: ${note}`,
      );
      return this.facultyView(await this.loadEvent(event.id));
    }
    if (dto.confirm !== true) {
      throw new BadRequestException('Tick the box to confirm your review.');
    }
    const hostAsked = Boolean(event.host?.trim() && event.hostEmail?.trim());
    // A host who already confirmed (record returned by CIEL PK and approved again) is not asked twice.
    if (hostAsked && !event.hostConfirmedAt) {
      const token = randomBytes(24).toString('hex');
      const code = String(randomInt(100000, 1000000));
      const moved = await this.moveStage(
        event.id,
        'faculty',
        {
          stage: 'host',
          facultyApprovedAt: new Date(),
          hostToken: token,
          hostCodeHash: hostCodeHash(token, code),
          hostCodeExpiresAt: new Date(Date.now() + QCI_HOST_CODE_TTL_MS),
          hostAttempts: 0,
        },
        this.entry('faculty-approved', viewer.id),
      );
      if (!moved) throw this.raced();
      await this.emailHost(event, token, code);
    } else {
      const moved = await this.moveStage(
        event.id,
        'faculty',
        { stage: 'ciel', facultyApprovedAt: new Date() },
        this.entry('faculty-approved', viewer.id),
      );
      if (!moved) throw this.raced();
    }
    await this.notify(
      event.leadUserId,
      'Faculty approved the event record',
      hostAsked
        ? `${event.facultyName || 'Faculty'} approved "${event.title}". ${event.host} has been asked to confirm it took place.`
        : `${event.facultyName || 'Faculty'} approved "${event.title}". It is with CIEL PK for final approval.`,
    );
    return this.facultyView(await this.loadEvent(event.id));
  }

  /* ---------------- phase 3: host confirmation (public link + one-time code) ---------------- */

  async hostView(token: string) {
    const event = await this.loadByHostToken(token);
    const regs = await this.regRepo.find({
      where: { eventId: event.id, status: 'registered' },
      select: ['id', 'checkInAt'],
    });
    const expired =
      !event.hostCodeExpiresAt ||
      event.hostCodeExpiresAt.getTime() < Date.now();
    // Once the host step is over, the link only says so: no event details any more.
    if (event.stage !== 'host') {
      return {
        stage: event.stage,
        title: event.title,
        eventDate: event.eventDate,
        startTime: '',
        endTime: '',
        location: '',
        host: event.host,
        leadName: '',
        facultyName: '',
        university: '',
        summary: '',
        attended: 0,
        confirmed: Boolean(event.hostConfirmedAt),
        expired: false,
        locked: false,
      };
    }
    return {
      stage: event.stage,
      title: event.title,
      eventDate: event.eventDate,
      startTime: event.startTime,
      endTime: event.endTime,
      location: event.online ? 'Online event' : event.location,
      host: event.host,
      leadName: event.leadName ?? '',
      facultyName: event.facultyName,
      university: event.university,
      summary: event.summary ?? '',
      attended: regs.filter((r) => r.checkInAt).length,
      confirmed: Boolean(event.hostConfirmedAt),
      expired: event.stage === 'host' && expired,
      locked:
        event.stage === 'host' && event.hostAttempts >= QCI_HOST_MAX_ATTEMPTS,
    };
  }

  async hostConfirm(token: string, code: string) {
    const event = await this.loadByHostToken(token);
    if (event.hostConfirmedAt && event.stage !== 'host') {
      return this.hostView(token);
    }
    if (event.stage !== 'host') {
      throw new BadRequestException(
        'This event is not waiting for your confirmation.',
      );
    }
    if (
      !event.hostCodeExpiresAt ||
      event.hostCodeExpiresAt.getTime() < Date.now()
    ) {
      throw new BadRequestException(
        'This code has expired. Ask CIEL PK to send a new one.',
      );
    }
    // Count the attempt first, atomically: parallel guesses cannot get past the limit.
    const counted = await this.eventRepo
      .createQueryBuilder()
      .update(QciOpenEvent)
      .set({ hostAttempts: () => '"hostAttempts" + 1' })
      .where('id = :id', { id: event.id })
      .andWhere('"hostAttempts" < :max', { max: QCI_HOST_MAX_ATTEMPTS })
      .execute();
    if (!counted.affected) {
      throw new BadRequestException(
        'Too many wrong codes. Ask CIEL PK to send a new one.',
      );
    }
    const stored = Buffer.from(event.hostCodeHash || '', 'hex');
    const given = Buffer.from(hostCodeHash(token, code), 'hex');
    const ok =
      stored.length === given.length &&
      stored.length > 0 &&
      timingSafeEqual(stored, given);
    if (!ok) {
      throw new BadRequestException(
        'That code is not right. Check the email and try again.',
      );
    }
    const moved = await this.moveStage(
      event.id,
      'host',
      { stage: 'ciel', hostConfirmedAt: new Date() },
      this.entry('host-confirmed', 'host', event.host),
    );
    if (!moved) throw this.raced();
    await this.notify(
      event.leadUserId,
      'Host confirmed the event',
      `${event.host} confirmed "${event.title}" took place. It is with CIEL PK for final approval.`,
    );
    return this.hostView(token);
  }

  /** CIEL PK: send the host a new link and code (expired, locked, or lost email). */
  async adminResendHost(adminId: string, id: string) {
    const event = await this.loadEvent(id);
    if (event.stage !== 'host') {
      throw new BadRequestException('This event is not waiting for the host.');
    }
    const token = randomBytes(24).toString('hex');
    const code = String(randomInt(100000, 1000000));
    await this.eventRepo.update(
      { id: event.id },
      {
        hostToken: token,
        hostCodeHash: hostCodeHash(token, code),
        hostCodeExpiresAt: new Date(Date.now() + QCI_HOST_CODE_TTL_MS),
        hostAttempts: 0,
      },
    );
    await this.emailHost(event, token, code);
    void adminId;
    return this.adminGet(event.id);
  }

  /* ---------------- phase 3: CIEL PK final approval ---------------- */

  async cielDecide(adminId: string, id: string, dto: QciReviewDto) {
    const event = await this.loadEvent(id);
    if (event.stage !== 'ciel') {
      throw new BadRequestException(
        'This record is not waiting for CIEL PK final approval.',
      );
    }
    const note = String(dto.note ?? '')
      .trim()
      .slice(0, QCI_CLOSE_MAX.note);
    if (dto.action === 'return') {
      const moved = await this.moveStage(
        event.id,
        'ciel',
        { stage: 'faculty', returnNote: note },
        this.entry('ciel-returned', adminId, note || undefined),
      );
      if (!moved) throw this.raced();
      const faculty = await this.facultyAccountFor(event.facultyEmail);
      if (faculty) {
        await this.notify(
          faculty.id,
          'Open event record returned',
          `CIEL PK returned the record of "${event.title}" to you${note ? `: ${note}` : '.'}`,
        );
      }
      return this.adminGet(event.id);
    }
    if (dto.confirm !== true) {
      throw new BadRequestException('Tick the box to confirm the rule check.');
    }
    const credited = await this.credit(event, adminId);
    const logId = (await this.loadEvent(event.id)).quickWorkLogId;
    if (logId) await this.quickWork?.afterOpenEventCredited(logId);
    const ids = credited.map((c) => c.userId);
    for (let i = 0; i < ids.length; i += 25) {
      await Promise.all(
        credited
          .slice(i, i + 25)
          .map((c) =>
            this.notify(
              c.userId,
              'Hours credited',
              `${(c.minutes / 60).toFixed(2).replace(/\.?0+$/, '')} hours from "${event.title}" are now on your Quick Impact Log.`,
            ),
          ),
      );
    }
    await this.notify(
      event.leadUserId,
      'Event record approved',
      `CIEL PK gave final approval to "${event.title}". Hours are credited to ${credited.length} students.`,
    );
    return this.adminGet(event.id);
  }

  /**
   * Final approval in one transaction: every verified or cleared student with minutes, less anyone
   * whose time is already claimed elsewhere (same rules as Quick Impact Log), gets their hours on one
   * approved Quick Impact Log linked to the event. The event moves to approved.
   */
  private async credit(event: QciOpenEvent, adminId: string) {
    const fields = this.fields(event);
    const rows = await this.roster(event);
    const regs = await this.regRepo.find({
      where: { eventId: event.id, status: 'registered' },
    });
    const regById = new Map(regs.map((r) => [r.id, r]));
    const candidates = rows
      .filter((r) => r.status === 'verified' || r.status === 'cleared')
      .map((r) => {
        const reg = regById.get(r.id) as QciOpenEventRegistration;
        const out = reg.checkOutAt ?? reg.adjustedOutAt;
        const win =
          reg.checkInAt && out
            ? creditedWindow(fields, reg.checkInAt.getTime(), out.getTime())
            : null;
        return { reg, win };
      })
      .filter(
        (
          c,
        ): c is {
          reg: QciOpenEventRegistration;
          win: NonNullable<typeof c.win>;
        } => Boolean(c.win),
      );
    const users = candidates.length
      ? await this.userRepo.find({
          where: candidates.map((c) => ({ id: c.reg.studentUserId })),
          select: ['id', 'name', 'email', 'registrationNumber'],
        })
      : [];
    const userById = new Map(users.map((u) => [u.id, u]));
    const conflicts =
      (await this.quickWork?.claimConflicts(
        event.eventDate,
        candidates.map((c) => ({
          userId: c.reg.studentUserId,
          name: c.reg.name,
          email: userById.get(c.reg.studentUserId)?.email ?? '',
          startTime: c.win.startTime,
          endTime: c.win.endTime,
          present: true,
          breakMinutes: Number(event.breakMinutes) || 0,
        })),
        null,
        ['approved'],
      )) ?? new Map<string, string[]>();
    const credited = candidates.filter(
      (c) => !conflicts.has(c.reg.studentUserId),
    );
    const now = new Date();
    await this.regRepo.manager.transaction(async (em) => {
      const locked = await em.query<Array<{ stage: string }>>(
        'SELECT "stage" FROM "qci_open_events" WHERE "id" = $1 FOR UPDATE',
        [event.id],
      );
      if (locked[0]?.stage !== 'ciel') throw this.raced();
      let logId: string | null = null;
      if (credited.length) {
        const logs = em.getRepository(QuickWorkLog);
        const sdgs = Array.isArray(event.sdgs) ? event.sdgs : [];
        const log = await logs.save(
          logs.create({
            leadUserId: event.leadUserId,
            status: 'approved',
            mode: 'team',
            university: (event.university ?? '').slice(0, 120),
            department: (event.department ?? '').slice(0, 120),
            facultyName: (event.facultyName ?? '').slice(0, 100),
            facultyEmail: (event.facultyEmail ?? '').slice(0, 120),
            title: (event.title ?? '').slice(0, 120),
            activityType: (event.activityType ?? '').slice(0, 60),
            activityTypeOther: event.activityTypeOther
              ? event.activityTypeOther.slice(0, 60)
              : null,
            activityDate: event.eventDate,
            startTime: event.startTime,
            endTime: event.endTime,
            location: (event.online ? 'Online event' : event.location).slice(
              0,
              180,
            ),
            locationPin: event.online ? null : event.locationPin.slice(0, 64),
            host: event.host ? event.host.slice(0, 120) : null,
            hostEmail: event.hostEmail ? event.hostEmail.slice(0, 120) : null,
            partners: [],
            sdg: sdgs[0] ?? null,
            secondarySdgs: sdgs.slice(1),
            summary: (event.summary ?? '').slice(0, 1000),
            peopleReached: event.peopleReached,
            peopleTarget: event.peopleTarget,
            visibility: event.visibility,
            evidence: event.evidence ?? [],
            consent: true,
            honest: true,
            reviewNote: null,
            reviewedByUserId: adminId,
            reviewedAt: now,
            submittedAt: event.submittedAt ?? now,
            history: [
              {
                action: 'approved',
                at: now.toISOString(),
                byUserId: adminId,
                note: `QCI open event ${event.id}`,
              },
            ],
            openEventId: event.id,
          }),
        );
        logId = log.id;
        const parts = em.getRepository(QuickWorkParticipant);
        await parts.save(
          credited.map((c) => {
            const u = userById.get(c.reg.studentUserId);
            return parts.create({
              logId: log.id,
              userId: c.reg.studentUserId,
              isLead: c.reg.isLead,
              name: (u?.name || c.reg.name || '').slice(0, 100),
              email: normalizeEmail(u?.email ?? '').slice(0, 120),
              studentId: (u?.registrationNumber || c.reg.studentId || '').slice(
                0,
                60,
              ),
              contact: null,
              joinStatus: 'joined',
              present: true,
              startTime: c.win.startTime,
              endTime: c.win.endTime,
              breakMinutes: Number(event.breakMinutes) || 0,
              minutes: c.win.minutes,
            });
          }),
          { chunk: 100 },
        );
      }
      const regRepo = em.getRepository(QciOpenEventRegistration);
      for (const c of candidates) {
        const why = conflicts.get(c.reg.studentUserId);
        await regRepo.update(
          { id: c.reg.id },
          why
            ? { creditedMinutes: 0, creditNote: why.join(' ').slice(0, 300) }
            : { creditedMinutes: c.win.minutes, creditNote: '' },
        );
      }
      const result = await em
        .createQueryBuilder()
        .update(QciOpenEvent)
        .set({
          stage: 'approved',
          cielApprovedAt: now,
          cielApprovedByUserId: adminId,
          quickWorkLogId: logId,
          history: () => `"history" || CAST(:entry AS jsonb)`,
        } as unknown as import('typeorm').QueryDeepPartialEntity<QciOpenEvent>)
        .setParameter(
          'entry',
          JSON.stringify([this.entry('ciel-approved', adminId)]),
        )
        .where('id = :id', { id: event.id })
        .andWhere('stage = :from', { from: 'ciel' })
        .execute();
      if (!result.affected) throw this.raced();
    });
    return credited.map((c) => ({
      userId: c.reg.studentUserId,
      minutes: c.win.minutes,
    }));
  }

  /* ---------------- CIEL PK (Super Admin): read-only ---------------- */

  async adminList() {
    const events = await this.eventRepo.find({
      where: { stage: Not('draft') },
      order: { updatedAt: 'DESC' },
      take: 300,
    });
    const [counts, attended] = await Promise.all([
      this.registeredCounts(events.map((e) => e.id)),
      this.checkedInCounts(events.map((e) => e.id)),
    ]);
    return events.map((e) => ({
      id: e.id,
      title: e.title,
      stage: e.stage,
      eventDate: e.eventDate,
      startTime: e.startTime,
      endTime: e.endTime,
      location: e.online ? 'Online event' : e.location,
      leadName: e.leadName ?? '',
      facultyName: e.facultyName,
      university: e.university,
      capacity: e.capacity,
      registered: counts.get(e.id) ?? 0,
      checkedIn: attended.get(e.id) ?? 0,
      updatedAt: e.updatedAt,
    }));
  }

  async adminGet(id: string) {
    const event = await this.loadEvent(id);
    // A draft never sent stays private to the lead; one withdrawn or sent back shows as "Not with CIEL PK yet".
    if (event.stage === 'draft' && !event.sentAt) {
      throw new NotFoundException('This event has not been sent yet.');
    }
    const roster = qciPreOpen(event.stage) ? [] : await this.roster(event);
    const record = this.ended(event)
      ? await this.recordOf(event, roster)
      : null;
    return {
      role: 'ciel' as const,
      event: this.publicEvent(event, {
        includeJoin: !qciPreOpen(event.stage),
      }),
      facultyEmail: event.facultyEmail,
      hostEmail: event.hostEmail,
      registered: roster.length,
      roster,
      history: event.history ?? [],
      ...this.summaryOf(event, roster),
      record,
      host: {
        asked: Boolean(event.host?.trim() && event.hostEmail?.trim()),
        confirmedAt: event.hostConfirmedAt ?? null,
        expiresAt: event.hostCodeExpiresAt ?? null,
        locked: event.hostAttempts >= QCI_HOST_MAX_ATTEMPTS,
      },
      review:
        event.stage === 'ciel' ? await this.cielSignals(event, roster) : null,
      quickWorkLogId: event.quickWorkLogId ?? null,
    };
  }

  /* ---------------- views ---------------- */

  private async leadView(event: QciOpenEvent) {
    const roster = qciPreOpen(event.stage) ? [] : await this.roster(event);
    return {
      role: 'lead' as const,
      event: this.publicEvent(event, {
        includeJoin: !qciPreOpen(event.stage),
      }),
      facultyNote: event.facultyNote,
      registered: roster.length,
      // While closing the record the lead sees each flagged student's photo before clearing them.
      roster:
        event.stage === 'proof'
          ? await this.withProofLinksWhere(
              event.id,
              roster,
              (r) => !r.isLead && r.hasProof && r.flags.length > 0,
            )
          : roster,
      ...this.summaryOf(event, roster),
      record: this.ended(event) ? await this.recordOf(event, roster) : null,
    };
  }

  private async facultyView(event: QciOpenEvent) {
    const roster = qciPreOpen(event.stage) ? [] : await this.roster(event);
    const record = this.ended(event)
      ? await this.recordOf(event, roster)
      : null;
    let review: {
      exceptions: unknown[];
      sample: unknown[];
      autoVerified: number;
    } | null = null;
    if (event.stage === 'faculty') {
      const exceptions = roster.filter(
        (r) =>
          !r.isLead &&
          r.checkInAt &&
          r.flags.length &&
          r.leadDecision &&
          r.hasProof,
      );
      const sampleIds = new Set(event.sample ?? []);
      const lead = roster.find((r) => r.isLead && r.checkInAt);
      const sample = [
        ...(lead ? [lead] : []),
        ...roster.filter((r) => sampleIds.has(r.id)),
      ];
      review = {
        exceptions: await this.withProofLinks(event.id, exceptions),
        sample: await this.withProofLinks(event.id, sample),
        autoVerified: roster.filter((r) => !r.isLead && r.status === 'verified')
          .length,
      };
    }
    return {
      role: 'faculty' as const,
      event: this.publicEvent(event, {
        includeJoin: !qciPreOpen(event.stage),
      }),
      // The faculty member's own note (sent back or rejected), shown back to them.
      facultyNote: event.facultyNote ?? '',
      registered: roster.length,
      roster,
      ...this.summaryOf(event, roster),
      record,
      review,
    };
  }

  private async joinView(event: QciOpenEvent, viewerId: string) {
    const [reg, me, count] = await Promise.all([
      this.regRepo.findOne({
        where: { eventId: event.id, studentUserId: viewerId },
      }),
      this.userRepo.findOne({
        where: { id: viewerId },
        select: [
          'id',
          'name',
          'email',
          'registrationNumber',
          'department',
          'university',
          'phone',
        ],
      }),
      this.registeredCounts([event.id]),
    ]);
    const registered = count.get(event.id) ?? 0;
    const mine = reg && reg.status === 'registered' ? reg : null;
    // Summary counts from check-in on (the roster itself is never sent to a student).
    const counted =
      qciPreOpen(event.stage) || event.stage === 'open'
        ? []
        : await this.roster(event);
    return {
      role: 'student' as const,
      ...this.summaryOf(event, counted),
      event: this.publicEvent(event, { includeJoin: true }),
      registered,
      spotsLeft: Math.max(0, event.capacity - registered),
      registration: mine
        ? {
            id: mine.id,
            registeredAt: mine.registeredAt,
            walkIn: mine.walkIn,
            isLead: mine.isLead,
            ...this.attendanceOf(
              event,
              mine,
              await this.dupsFor(event.id, mine),
            ),
            proofName: mine.proofName || '',
            proofUrl: mine.proofUrl ? await this.signUrl(mine.proofUrl) : '',
          }
        : null,
      // After the event: the lead's description of what the group did.
      summary: this.ended(event) ? (event.summary ?? '') : '',
      // Marshals get a slim desk roster (names and IDs only) to mark students without a phone.
      desk:
        mine?.marshal && event.stage === 'live'
          ? await this.deskRoster(event.id)
          : null,
      blockReason: mine
        ? null
        : reg?.status === 'removed'
          ? 'The activity lead removed you from this event.'
          : registrationBlock({
              stage: event.stage,
              eventDate: event.eventDate,
              endTime: event.endTime,
              capacity: event.capacity,
              registered,
              audience: event.audience,
              eventUniversity: event.university,
              studentUniversity: me?.university ?? '',
              now: Date.now(),
            }),
      // The student's own profile, shown read-only on their form (never to anyone else).
      me: me
        ? {
            name: me.name ?? '',
            email: me.email ?? '',
            studentId: me.registrationNumber ?? '',
            department: me.department ?? '',
            university: me.university ?? '',
            phone: me.phone ?? '',
          }
        : null,
    };
  }

  /** Event facts safe for the lead, faculty and invited students (no faculty / host email). */
  private publicEvent(event: QciOpenEvent, opts: { includeJoin: boolean }) {
    const fields = this.fields(event);
    return {
      id: event.id,
      stage: event.stage,
      title: event.title,
      leadName: event.leadName ?? '',
      leadStudentId: event.leadStudentId ?? '',
      activityType: event.activityType,
      activityTypeOther: event.activityTypeOther,
      eventDate: event.eventDate,
      startTime: event.startTime,
      endTime: event.endTime,
      online: event.online,
      location: event.location,
      locationPin: event.online ? '' : event.locationPin,
      radiusMeters: event.radiusMeters,
      host: event.host,
      // The host is asked to confirm after the event (their email itself is never sent).
      hostConfirms: Boolean(event.host?.trim() && event.hostEmail?.trim()),
      sdgs: event.sdgs ?? [],
      capacity: event.capacity,
      audience: event.audience,
      audienceLabel: QCI_OPEN_EVENT_AUDIENCE_LABEL[event.audience] ?? '',
      breakMinutes: event.breakMinutes,
      checkInOpensBefore: event.checkInOpensBefore,
      checkInCloses: event.checkInCloses,
      checkOutOpens: event.checkOutOpens,
      checkOutClosesAfter: event.checkOutClosesAfter,
      windows: attendanceWindows(fields),
      university: event.university,
      department: event.department,
      facultyName: event.facultyName,
      joinCode: opts.includeJoin ? event.joinCode : null,
      sentAt: event.sentAt,
      endorsedAt: event.endorsedAt,
      liveStartedAt: event.liveStartedAt ?? null,
      endedAt: event.endedAt ?? null,
      checkInUnlockAt: Number.isFinite(checkInUnlockAt(fields))
        ? new Date(checkInUnlockAt(fields)).toISOString()
        : null,
    };
  }

  /** The lead's own draft (all editable fields, including emails they typed). */
  async getDraftFields(viewer: Viewer, id: string) {
    const event = await this.loadAsLead(viewer, id);
    const me = await this.loadUser(viewer.id);
    return {
      leadName: me.name ?? '',
      leadEmail: me.email ?? '',
      ...this.fields(event),
      id: event.id,
      stage: event.stage,
      facultyNote: event.facultyNote,
      joinCode: event.joinCode,
    };
  }

  private async roster(event: QciOpenEvent) {
    const regs = await this.regRepo.find({
      where: { eventId: event.id, status: 'registered' },
      order: { isLead: 'DESC', registeredAt: 'ASC' },
      take: 600,
    });
    const dups = this.dupHashes(regs);
    return regs.map((r) => ({
      id: r.id,
      name: r.name,
      studentId: r.studentId,
      department: r.department,
      isLead: r.isLead,
      walkIn: r.walkIn,
      registeredAt: r.registeredAt,
      ...this.attendanceOf(event, r, dups),
    }));
  }

  /** Photo hashes used by more than one student on this event. */
  private dupHashes(regs: QciOpenEventRegistration[]): Set<string> {
    const seen = new Map<string, number>();
    for (const r of regs) {
      if (r.status !== 'registered' || !r.proofHash || !r.proofUrl) continue;
      seen.set(r.proofHash, (seen.get(r.proofHash) ?? 0) + 1);
    }
    return new Set([...seen].filter(([, n]) => n > 1).map(([h]) => h));
  }

  /** Attendance, proof and decision facts for one registration (no coordinates, no device hash). */
  private attendanceOf(
    event: QciOpenEvent,
    r: QciOpenEventRegistration,
    dups: Set<string> = new Set(),
  ) {
    const ended = qciEndedStage(event.stage);
    const out = r.checkOutAt ?? r.adjustedOutAt ?? null;
    const flags = attendanceFlags(
      {
        checkInAt: r.checkInAt ?? null,
        checkOutAt: r.checkOutAt ?? null,
        checkInMode: r.checkInMode || '',
        checkInGpsOk: r.checkInGpsOk ?? null,
        sharedDevice: Boolean(r.sharedDevice),
        walkIn: Boolean(r.walkIn),
        dupPhoto: Boolean(r.proofHash && r.proofUrl && dups.has(r.proofHash)),
      },
      { online: Boolean(event.online), ended },
    );
    const hasProof = r.isLead
      ? (event.evidence ?? []).length > 0
      : Boolean(r.proofUrl);
    const status: QciPersonStatus = personStatus(
      {
        checkInAt: r.checkInAt ?? null,
        checkOutAt: r.checkOutAt ?? null,
        isLead: r.isLead,
        hasProof,
        flags,
        leadDecision: r.leadDecision || '',
        facultyRejected: Boolean(r.facultyRejected),
      },
      ended,
    );
    return {
      marshal: Boolean(r.marshal),
      checkInAt: r.checkInAt ?? null,
      checkOutAt: r.checkOutAt ?? null,
      adjustedOutAt: r.adjustedOutAt ?? null,
      checkInMode: r.checkInMode || '',
      gpsOk: r.checkInGpsOk ?? null,
      sharedDevice: Boolean(r.sharedDevice),
      minutes: creditedMinutes(
        this.fields(event),
        r.checkInAt ? r.checkInAt.getTime() : null,
        out ? out.getTime() : null,
      ),
      flags,
      status,
      hasProof,
      proofCaption: r.proofCaption || '',
      proofAt: r.proofAt ?? null,
      leadDecision: r.leadDecision || '',
      facultyRejected: Boolean(r.facultyRejected),
      creditedMinutes: r.creditedMinutes || 0,
      creditNote: r.creditNote || '',
    };
  }

  private ended(event: QciOpenEvent) {
    return qciEndedStage(event.stage);
  }

  /**
   * What every stakeholder's summary shows: checked in and proof received (from check-in on),
   * verified students and person-hours (after the event; credited hours once approved), and the
   * record trail. Counts only, never names.
   */
  private summaryOf(
    event: QciOpenEvent,
    rows: Array<{
      checkInAt: Date | null;
      hasProof: boolean;
      status: QciPersonStatus;
      minutes: number;
      creditedMinutes: number;
    }>,
  ) {
    const approved = event.stage === 'approved';
    const credit = !this.ended(event)
      ? []
      : approved
        ? rows.filter((r) => r.creditedMinutes > 0)
        : rows.filter((r) => r.status === 'verified' || r.status === 'cleared');
    const stats = {
      checkedIn: rows.filter((r) => r.checkInAt).length,
      proofs: rows.filter((r) => r.checkInAt && r.hasProof).length,
      credited: credit.length,
      minutes: credit.reduce(
        (a, r) => a + (approved ? r.creditedMinutes : r.minutes),
        0,
      ),
    };
    return {
      stats,
      trail: qciTrail(event.history ?? [], {
        lead: event.leadName ?? '',
        faculty: event.facultyName ?? '',
        host: event.host ?? '',
        credited: approved
          ? { students: stats.credited, minutes: stats.minutes }
          : null,
      }),
    };
  }

  /** Proof links only on the rows that need one (signed, short-lived). */
  private async withProofLinksWhere<T extends { id: string }>(
    eventId: string,
    rows: T[],
    want: (r: T) => boolean,
  ) {
    const signed = new Map(
      (await this.withProofLinks(eventId, rows.filter(want))).map((r) => [
        r.id,
        r.proofUrl,
      ]),
    );
    return rows.map((r) => ({ ...r, proofUrl: signed.get(r.id) ?? '' }));
  }

  /** Duplicate-photo hashes on this event, looked up only when this student has a photo hash. */
  private async dupsFor(eventId: string, r: QciOpenEventRegistration) {
    if (!r.proofHash || !r.proofUrl) return new Set<string>();
    const n = await this.regRepo.count({
      where: { eventId, status: 'registered', proofHash: r.proofHash },
    });
    return n > 1 ? new Set([r.proofHash]) : new Set<string>();
  }

  /** Review rows with a short-lived link to each student's proof photo. */
  private async withProofLinks<T extends { id: string }>(
    eventId: string,
    rows: T[],
  ) {
    if (!rows.length) return [];
    const regs = await this.regRepo.find({
      where: rows.map((r) => ({ id: r.id, eventId })),
      select: ['id', 'proofUrl'],
    });
    const urlOf = new Map(regs.map((r) => [r.id, r.proofUrl]));
    return Promise.all(
      rows.map(async (r) => ({
        ...r,
        proofUrl: urlOf.get(r.id)
          ? await this.signUrl(urlOf.get(r.id) as string)
          : '',
      })),
    );
  }

  /** The audit view for final approval: how each signal held up, exceptions, and double claims. */
  private async cielSignals(
    event: QciOpenEvent,
    roster: Array<{
      id: string;
      name: string;
      isLead: boolean;
      checkInAt: Date | null;
      checkOutAt: Date | null;
      checkInMode: string;
      gpsOk: boolean | null;
      sharedDevice: boolean;
      hasProof: boolean;
      flags: string[];
      status: QciPersonStatus;
      facultyRejected: boolean;
      adjustedOutAt: Date | null;
    }>,
  ) {
    const att = roster.filter((r) => r.checkInAt);
    const signals: Array<[string, number]> = [
      ['Verified CIEL account', att.length],
      [
        event.online
          ? 'Live session code at check-in'
          : 'Live QR scan at check-in',
        att.filter((r) => r.checkInMode === 'qr').length,
      ],
      ['Check-out scan', att.filter((r) => r.checkOutAt).length],
      ...(event.online
        ? []
        : ([
            [
              'GPS inside the venue radius',
              att.filter((r) => r.checkInMode === 'qr' && r.gpsOk === true)
                .length,
            ],
          ] as Array<[string, number]>)),
      ['One phone per account', att.filter((r) => !r.sharedDevice).length],
      ['Own photo and caption', att.filter((r) => r.hasProof).length],
      [
        'Photo not reused',
        att.filter((r) => r.hasProof && !r.flags.includes(QCI_FLAG.dup)).length,
      ],
    ];
    const reasons = Object.values(QCI_FLAG)
      .map((reason) => {
        const g = att.filter((r) => r.flags.includes(reason));
        return {
          reason,
          count: g.length,
          cleared: g.filter((r) => r.status === 'cleared').length,
        };
      })
      .filter((x) => x.count);
    // Who would not be credited because the same time is already claimed elsewhere.
    const fields = this.fields(event);
    const candidates = roster
      .filter((r) => r.status === 'verified' || r.status === 'cleared')
      .map((r) => {
        const out = r.checkOutAt ?? r.adjustedOutAt;
        const win =
          r.checkInAt && out
            ? creditedWindow(fields, r.checkInAt.getTime(), out.getTime())
            : null;
        return { r, win };
      })
      .filter((c) => c.win);
    const regs = candidates.length
      ? await this.regRepo.find({
          where: candidates.map((c) => ({ id: c.r.id })),
          select: ['id', 'studentUserId'],
        })
      : [];
    const userOf = new Map(regs.map((x) => [x.id, x.studentUserId]));
    const conflicts =
      (await this.quickWork?.claimConflicts(
        event.eventDate,
        candidates.map((c) => ({
          userId: userOf.get(c.r.id) ?? '',
          name: c.r.name,
          email: '',
          startTime: c.win?.startTime ?? null,
          endTime: c.win?.endTime ?? null,
          present: true,
          breakMinutes: Number(event.breakMinutes) || 0,
        })),
        null,
        ['approved'],
      )) ?? new Map<string, string[]>();
    return {
      attended: att.length,
      signals: signals.map(([label, count]) => ({ label, count })),
      reasons,
      facultyRejected: roster.filter((r) => r.facultyRejected).length,
      doubleClaims: [...conflicts.values()].map((list) => list.join(' ')),
    };
  }

  /** The event record as the lead, faculty, CIEL PK and students see it (evidence links signed). */
  private async recordOf(
    event: QciOpenEvent,
    rows: Array<{
      status: QciPersonStatus;
      minutes: number;
      checkInAt: Date | null;
    }>,
  ) {
    const by: Record<string, number> = {};
    for (const r of rows) by[r.status] = (by[r.status] ?? 0) + 1;
    const credit = rows.filter(
      (r) => r.status === 'verified' || r.status === 'cleared',
    );
    return {
      summary: event.summary ?? '',
      peopleTarget: event.peopleTarget ?? null,
      peopleReached: event.peopleReached ?? null,
      visibility: event.visibility,
      evidence: await Promise.all(
        (event.evidence ?? []).map(async (e) => ({
          ...e,
          url: await this.signUrl(e.url),
        })),
      ),
      consent: Boolean(event.closeConsent),
      honest: Boolean(event.closeHonest),
      submittedAt: event.submittedAt ?? null,
      returnNote: event.returnNote ?? '',
      hostConfirmedAt: event.hostConfirmedAt ?? null,
      facultyApprovedAt: event.facultyApprovedAt ?? null,
      cielApprovedAt: event.cielApprovedAt ?? null,
      kpis: {
        attended: rows.filter((r) => r.checkInAt).length,
        credited: credit.length,
        minutes: credit.reduce((a, r) => a + r.minutes, 0),
        by,
      },
    };
  }

  private async signUrl(url: string): Promise<string> {
    const key = this.s3Service?.keyFromPublicUrl(
      String(url || '').split(/[?#]/)[0],
    );
    if (!key || !this.s3Service) return '';
    try {
      return await this.s3Service.presignGetObject(key, 3600);
    } catch (e) {
      this.logger.warn(
        `Open-event evidence link failed: ${(e as Error).message}`,
      );
      return '';
    }
  }

  private async presign(
    folder: string,
    dto: QciPresignDto,
    photoOnly: boolean,
  ) {
    if (!this.s3Service) {
      throw new BadRequestException(
        'File uploads are not available right now.',
      );
    }
    const okType = photoOnly
      ? /^image\/(jpeg|png|webp|gif|heic|heif)$/.test(dto.contentType)
      : (QUICK_WORK_EVIDENCE_TYPES as readonly string[]).includes(
          dto.contentType,
        );
    if (!okType) {
      throw new BadRequestException(
        photoOnly
          ? `${dto.filename}: use a photo (JPG, PNG, WEBP, GIF or HEIC).`
          : `${dto.filename}: use a photo, PDF, Word, Excel, PowerPoint, text, video or audio file.`,
      );
    }
    const max = photoOnly ? 25 * 1024 * 1024 : QUICK_WORK_MAX_EVIDENCE_BYTES;
    if (dto.size > max) {
      throw new BadRequestException(
        `${dto.filename} exceeds ${max / (1024 * 1024)} MB.`,
      );
    }
    return this.s3Service.presignPutObject({
      folder,
      originalName: dto.filename,
      contentType: dto.contentType,
      contentLength: dto.size,
    });
  }

  /** A student who checked in, while proof can still be added (during check-in or the proof window). */
  private async loadForProof(viewer: Viewer, id: string) {
    const event = await this.loadEvent(id);
    if (event.stage !== 'live' && event.stage !== 'proof') {
      throw new BadRequestException(
        'Proof can be added only during the event and its proof window.',
      );
    }
    const reg = await this.regRepo.findOne({
      where: {
        eventId: event.id,
        studentUserId: viewer.id,
        status: 'registered',
      },
    });
    if (!reg || !reg.checkInAt) {
      throw new BadRequestException(
        'Check in first. Proof is for students who attended.',
      );
    }
    if (reg.isLead) {
      throw new BadRequestException(
        'As the activity lead, add event photos to the record instead.',
      );
    }
    return { event, reg };
  }

  private raced() {
    return new ConflictException(
      'This event was changed at the same time. Refresh and try again.',
    );
  }

  private async loadByEndorseToken(token: string) {
    const clean = String(token ?? '')
      .trim()
      .toLowerCase();
    if (!/^[0-9a-f]{48}$/.test(clean)) {
      throw new NotFoundException(
        'This link is not valid. A newer email may have replaced it.',
      );
    }
    const row = await this.eventRepo.findOne({
      where: { endorseToken: clean },
    });
    if (!row) {
      throw new NotFoundException(
        'This link is not valid. A newer email may have replaced it.',
      );
    }
    return row;
  }

  private async loadByHostToken(token: string) {
    const clean = String(token ?? '')
      .trim()
      .toLowerCase();
    if (!/^[0-9a-f]{48}$/.test(clean)) {
      throw new NotFoundException('This confirmation link is not valid.');
    }
    const row = await this.eventRepo
      .createQueryBuilder('e')
      .addSelect('e.hostCodeHash')
      .where('e.hostToken = :t', { t: clean })
      .getOne();
    if (!row)
      throw new NotFoundException('This confirmation link is not valid.');
    return row;
  }

  private async emailHost(event: QciOpenEvent, token: string, code: string) {
    if (!event.hostEmail) return;
    await this.mailService
      ?.sendQciOpenEventHostConfirm({
        to: event.hostEmail,
        host: event.host,
        title: event.title,
        eventDate: event.eventDate,
        location: event.online ? 'Online event' : event.location,
        leadName: event.leadName || 'the activity lead',
        facultyName: event.facultyName,
        token,
        code,
      })
      .catch((e: Error) =>
        this.logger.warn(`Open-event host email failed: ${e.message}`),
      );
  }

  private async deskRoster(eventId: string) {
    const regs = await this.regRepo.find({
      where: { eventId, status: 'registered' },
      order: { registeredAt: 'ASC' },
      take: 600,
    });
    return regs.map((r) => ({
      id: r.id,
      name: r.name,
      studentId: r.studentId,
      checkedIn: Boolean(r.checkInAt),
    }));
  }

  /** After a desk action: the lead's full view, or the marshal's student view. */
  private async deskView(event: QciOpenEvent, viewerId: string) {
    const fresh = await this.loadEvent(event.id);
    return fresh.leadUserId === viewerId
      ? this.leadView(fresh)
      : this.joinView(fresh, viewerId);
  }

  /** Only the lead or a marshal of this event may run the desk. */
  private async assertDesk(viewer: Viewer, event: QciOpenEvent) {
    if (event.leadUserId === viewer.id) return;
    const reg = await this.regRepo.findOne({
      where: {
        eventId: event.id,
        studentUserId: viewer.id,
        status: 'registered',
        marshal: true,
      },
    });
    if (!reg) {
      throw new ForbiddenException(
        'Only the activity lead or a marshal can run the check-in desk.',
      );
    }
  }

  private async secretOf(eventId: string): Promise<string> {
    const row = await this.eventRepo
      .createQueryBuilder('e')
      .select('e.id', 'id')
      .addSelect('e.liveSecret', 'liveSecret')
      .where('e.id = :id', { id: eventId })
      .getRawOne<{ id: string; liveSecret: string }>();
    return row?.liveSecret ?? '';
  }

  /** One phone, one account: if another student on this event used this phone, flag both. */
  private async markSharedDevice(
    eventId: string,
    reg: QciOpenEventRegistration,
    hash: string,
  ): Promise<boolean> {
    const others = await this.regRepo.find({
      where: {
        eventId,
        deviceHash: hash,
        studentUserId: Not(reg.studentUserId),
      },
      select: ['id', 'sharedDevice'],
    });
    if (!others.length) return false;
    const unflagged = others.filter((o) => !o.sharedDevice).map((o) => o.id);
    if (unflagged.length) {
      await this.regRepo
        .createQueryBuilder()
        .update(QciOpenEventRegistration)
        .set({ sharedDevice: true })
        .whereInIds(unflagged)
        .execute();
    }
    return true;
  }

  /** Walk-in at the venue: same capacity and audience rules, registered as a walk-in. */
  private async registerWalkIn(
    event: QciOpenEvent,
    userId: string,
    whatsappReminders?: boolean,
  ) {
    if (event.leadUserId === userId) {
      throw new BadRequestException('You lead this event.');
    }
    const me = await this.loadUser(userId);
    await this.regRepo.manager.transaction(async (em) => {
      const rows = await em.query<
        Array<{ stage: QciOpenEvent['stage']; capacity: number }>
      >(
        'SELECT "stage", "capacity" FROM "qci_open_events" WHERE "id" = $1 FOR UPDATE',
        [event.id],
      );
      const current = rows[0];
      if (!current || current.stage !== 'live') {
        throw new BadRequestException('Check-in is not live.');
      }
      const regs = em.getRepository(QciOpenEventRegistration);
      const registered = await regs.count({
        where: { eventId: event.id, status: 'registered' },
      });
      if (registered >= Number(current.capacity)) {
        throw new BadRequestException('This event is full.');
      }
      if (
        event.audience === 'university' &&
        !sameUniversity(event.university, me.university ?? '')
      ) {
        throw new BadRequestException(
          `This event is open to students of ${event.university} only.`,
        );
      }
      await this.upsertRegistration(
        event.id,
        me,
        {
          consent: true,
          whatsappReminders: whatsappReminders === true,
          walkIn: true,
        },
        regs,
      );
    });
  }

  private async checkedInCounts(ids: string[]): Promise<Map<string, number>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const rows = await this.regRepo
      .createQueryBuilder('r')
      .select('r.eventId', 'eventId')
      .addSelect('COUNT(*)', 'n')
      .where('r.eventId IN (:...ids)', { ids: unique })
      .andWhere('r.status = :s', { s: 'registered' })
      .andWhere('r.checkInAt IS NOT NULL')
      .groupBy('r.eventId')
      .getRawMany<{ eventId: string; n: string }>();
    return new Map(rows.map((r) => [r.eventId, Number(r.n)]));
  }

  /* ---------------- helpers ---------------- */

  private fields(event: QciOpenEvent): QciOpenEventFields {
    return {
      title: event.title ?? '',
      activityType: event.activityType ?? '',
      activityTypeOther: event.activityTypeOther ?? '',
      eventDate: event.eventDate ?? '',
      startTime: event.startTime ?? '',
      endTime: event.endTime ?? '',
      online: Boolean(event.online),
      location: event.location ?? '',
      locationPin: event.locationPin ?? '',
      radiusMeters: Number(event.radiusMeters),
      host: event.host ?? '',
      hostEmail: event.hostEmail ?? '',
      sdgs: Array.isArray(event.sdgs) ? event.sdgs : [],
      capacity: Number(event.capacity),
      audience: event.audience === 'any' ? 'any' : 'university',
      breakMinutes: Number(event.breakMinutes),
      checkInOpensBefore: Number(event.checkInOpensBefore),
      checkInCloses: String(event.checkInCloses ?? ''),
      checkOutOpens: String(event.checkOutOpens ?? ''),
      checkOutClosesAfter: Number(event.checkOutClosesAfter),
      leadStudentId: event.leadStudentId ?? '',
      university: event.university ?? '',
      department: event.department ?? '',
      facultyName: event.facultyName ?? '',
      facultyEmail: event.facultyEmail ?? '',
    };
  }

  private applyFields(event: QciOpenEvent, dto: SaveQciOpenEventDto) {
    const target = event as unknown as Record<string, unknown>;
    for (const key of EDITABLE) {
      const value = dto[key];
      if (value === undefined) continue;
      if (typeof value === 'string') {
        target[key] =
          key === 'facultyEmail' || key === 'hostEmail'
            ? normalizeEmail(value)
            : value.trim();
      } else if (key === 'sdgs' && Array.isArray(value)) {
        target[key] = [
          ...new Set(
            value.filter((g) => Number.isInteger(g) && g >= 1 && g <= 17),
          ),
        ].slice(0, 5);
      } else {
        target[key] = value;
      }
    }
  }

  private async upsertRegistration(
    eventId: string,
    user: User,
    opts: {
      isLead?: boolean;
      consent: boolean;
      whatsappReminders?: boolean;
      walkIn?: boolean;
    },
    repo: Repository<QciOpenEventRegistration> = this.regRepo,
  ) {
    const row = {
      eventId,
      studentUserId: user.id,
      status: 'registered',
      isLead: Boolean(opts.isLead),
      consent: opts.consent,
      whatsappReminders: Boolean(opts.whatsappReminders),
      ...(opts.walkIn ? { walkIn: true } : {}),
      name: user.name ?? '',
      studentId: user.registrationNumber ?? '',
      department: user.department ?? '',
      university: user.university ?? '',
      cancelledAt: null,
    };
    await repo.upsert(row, ['eventId', 'studentUserId']);
  }

  private async registeredCounts(ids: string[]): Promise<Map<string, number>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const rows = await this.regRepo
      .createQueryBuilder('r')
      .select('r.eventId', 'eventId')
      .addSelect('COUNT(*)', 'n')
      .where('r.eventId IN (:...ids)', { ids: unique })
      .andWhere('r.status = :s', { s: 'registered' })
      .groupBy('r.eventId')
      .getRawMany<{ eventId: string; n: string }>();
    return new Map(rows.map((r) => [r.eventId, Number(r.n)]));
  }

  private async uniqueJoinCode(): Promise<string> {
    for (let i = 0; i < 8; i += 1) {
      const code = newJoinCode();
      if (!(await this.eventRepo.exist({ where: { joinCode: code } })))
        return code;
    }
    throw new ConflictException('Could not create a join code. Try again.');
  }

  /**
   * Moves the event to a new stage only if it is still at `from` (a conditional UPDATE), appending
   * the history entry in the same statement. False when someone else moved it first.
   */
  private async moveStage(
    id: string,
    from: QciOpenEvent['stage'],
    set: Partial<Omit<QciOpenEvent, 'history'>>,
    entry: QciOpenEventHistoryEntry,
  ): Promise<boolean> {
    const result = await this.eventRepo
      .createQueryBuilder()
      .update(QciOpenEvent)
      .set({
        ...set,
        history: () => `"history" || CAST(:entry AS jsonb)`,
      } as unknown as import('typeorm').QueryDeepPartialEntity<QciOpenEvent>)
      .setParameter('entry', JSON.stringify([entry]))
      .where('id = :id', { id })
      .andWhere('stage = :from', { from })
      .execute();
    return Boolean(result.affected);
  }

  private async loadEvent(id: string) {
    const event = await this.eventRepo.findOne({ where: { id } });
    if (!event) throw new NotFoundException('Event not found.');
    return event;
  }

  private async loadByCode(raw: string) {
    const code = String(raw ?? '')
      .trim()
      .toUpperCase();
    if (!/^[A-Z2-9]{6,12}$/.test(code))
      throw new NotFoundException('This join link is not valid.');
    const event = await this.eventRepo.findOne({ where: { joinCode: code } });
    if (!event) throw new NotFoundException('This join link is not valid.');
    return event;
  }

  private async loadAsLead(viewer: Viewer, id: string) {
    const event = await this.loadEvent(id);
    if (event.leadUserId !== viewer.id) {
      throw new ForbiddenException(
        'Only the activity lead can change this event.',
      );
    }
    return event;
  }

  private async loadAsFaculty(
    viewer: Viewer,
    id: string,
    opts: { sentDraft?: boolean } = {},
  ) {
    const event = await this.loadEvent(id);
    const email = await this.viewerEmail(viewer);
    const draftOk = opts.sentDraft && Boolean(event.sentAt);
    if (
      !event.facultyEmail ||
      event.facultyEmail !== email ||
      (event.stage === 'draft' && !draftOk)
    ) {
      throw new ForbiddenException('This event is not assigned to you.');
    }
    // Only an active faculty account (the same rule as at send time) may act on it.
    const account = await this.facultyAccountFor(email);
    if (!account || account.id !== viewer.id) {
      throw new ForbiddenException('This event is not assigned to you.');
    }
    return event;
  }

  private async loadUser(id: string) {
    const user = await this.userRepo.findOne({ where: { id } });
    if (!user) throw new ForbiddenException();
    return user;
  }

  private async viewerEmail(viewer: Viewer) {
    const user = await this.userRepo.findOne({
      where: { id: viewer.id },
      select: ['id', 'email'],
    });
    if (!user) throw new ForbiddenException();
    return normalizeEmail(user.email);
  }

  private async facultyAccountFor(email: string) {
    return this.userRepo
      .createQueryBuilder('u')
      .where('LOWER(u.email) = :email', { email: normalizeEmail(email) })
      .andWhere('u.role = :role', { role: UserRole.FACULTY })
      .andWhere('u.status IN (:...statuses)', {
        statuses: FACULTY_ACTIVE_STATUSES,
      })
      .getOne();
  }

  private entry(
    action: string,
    byUserId: string,
    note?: string,
  ): QciOpenEventHistoryEntry {
    return {
      action,
      at: new Date().toISOString(),
      byUserId,
      ...(note ? { note } : {}),
    };
  }

  private async notify(userId: string, title: string, message: string) {
    try {
      await this.notificationsService?.createNotification(userId, {
        type: 'quick_work',
        title,
        message,
      });
    } catch (e) {
      this.logger.warn(
        `Open-event notification failed: ${(e as Error).message}`,
      );
    }
  }
}
