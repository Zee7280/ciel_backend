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
import { Repository } from 'typeorm';
import { User } from '../../users/entities/user.entity';
import { UserRole } from '../../users/enums/user-role.enum';
import { MailService } from '../../mail/mail.service';
import { NotificationsService } from '../../notifications/notifications.service';
import {
  QciOpenEvent,
  QciOpenEventRegistration,
  type QciOpenEventHistoryEntry,
} from './qci-open-event.entity';
import type {
  EndorseQciOpenEventDto,
  RegisterQciOpenEventDto,
  SaveQciOpenEventDto,
} from './qci-open-event.dto';
import {
  QCI_OPEN_EVENT_AUDIENCE_LABEL,
  attendanceWindows,
  newJoinCode,
  normalizeEmail,
  openEventErrors,
  pktToday,
  registrationBlock,
  type QciOpenEventFields,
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
    if (event.stage !== 'draft') {
      throw new BadRequestException('Only a draft can be deleted.');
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
    event.history = [...(event.history ?? []), this.entry('sent', me.id)];
    const saved = await this.eventRepo.save(event);
    void this.notify(
      faculty.id,
      'Open event to endorse',
      `${me.name || 'A student'} asked you to endorse "${saved.title}" before registration opens.`,
    );
    void this.mailService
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
      joinCode:
        e.stage === 'draft' || e.stage === 'endorse' ? null : e.joinCode,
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
    if (!reg || event.stage === 'draft' || event.stage === 'endorse') {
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
      where: { facultyEmail: email, stage: 'endorse' },
    });
  }

  async getForFaculty(viewer: Viewer, id: string) {
    const event = await this.loadAsFaculty(viewer, id);
    return this.facultyView(event);
  }

  async endorse(viewer: Viewer, id: string, dto: EndorseQciOpenEventDto) {
    const event = await this.loadAsFaculty(viewer, id);
    if (event.stage !== 'endorse') {
      throw new BadRequestException(
        'This event is not waiting for endorsement.',
      );
    }
    const note = String(dto.note ?? '').trim();
    if (dto.action === 'return') {
      if (note.length < 8) {
        throw new BadRequestException(
          'Add a note of at least 8 characters so the lead knows what to change.',
        );
      }
      const moved = await this.moveStage(
        event.id,
        'endorse',
        { stage: 'draft', facultyNote: note.slice(0, 400) },
        this.entry('returned', viewer.id, note),
      );
      if (!moved) {
        throw new ConflictException(
          'This event was changed at the same time. Refresh and try again.',
        );
      }
      const saved = await this.loadEvent(event.id);
      void this.notify(
        event.leadUserId,
        'Open event sent back',
        `${event.facultyName || 'Faculty'} sent "${event.title}" back: ${note}`,
      );
      return this.facultyView(saved);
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
        endorsedByUserId: viewer.id,
        facultyNote: '',
      },
      this.entry('endorsed', viewer.id, note || undefined),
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
    const saved = await this.loadEvent(event.id);
    void this.notify(
      event.leadUserId,
      'Registration is open',
      `${event.facultyName || 'Faculty'} endorsed "${event.title}". Share the join link with students.`,
    );
    return this.facultyView(saved);
  }

  /* ---------------- students: join and register ---------------- */

  async joinPreview(viewer: Viewer, rawCode: string) {
    const event = await this.loadByCode(rawCode);
    if (event.stage === 'draft') {
      throw new NotFoundException('This join link is not active yet.');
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
    void this.notify(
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
    reg.status = 'cancelled';
    reg.cancelledAt = new Date();
    await this.regRepo.save(reg);
    return this.joinView(event, viewer.id);
  }

  /* ---------------- views ---------------- */

  private async leadView(event: QciOpenEvent) {
    const roster =
      event.stage === 'draft' || event.stage === 'endorse'
        ? []
        : await this.roster(event.id);
    return {
      role: 'lead' as const,
      event: this.publicEvent(event, {
        includeJoin: event.stage !== 'draft' && event.stage !== 'endorse',
      }),
      facultyNote: event.facultyNote,
      registered: roster.length,
      roster,
    };
  }

  private async facultyView(event: QciOpenEvent) {
    const roster =
      event.stage === 'endorse' || event.stage === 'draft'
        ? []
        : await this.roster(event.id);
    return {
      role: 'faculty' as const,
      event: this.publicEvent(event, { includeJoin: false }),
      registered: roster.length,
      roster,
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
    return {
      role: 'student' as const,
      event: this.publicEvent(event, { includeJoin: true }),
      registered,
      spotsLeft: Math.max(0, event.capacity - registered),
      registration: mine
        ? {
            id: mine.id,
            registeredAt: mine.registeredAt,
            walkIn: mine.walkIn,
            isLead: mine.isLead,
          }
        : null,
      blockReason: mine
        ? null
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

  private async roster(eventId: string) {
    const regs = await this.regRepo.find({
      where: { eventId, status: 'registered' },
      order: { isLead: 'DESC', registeredAt: 'ASC' },
      take: 600,
    });
    return regs.map((r) => ({
      id: r.id,
      name: r.name,
      studentId: r.studentId,
      department: r.department,
      isLead: r.isLead,
      walkIn: r.walkIn,
      registeredAt: r.registeredAt,
    }));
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
    opts: { isLead?: boolean; consent: boolean; whatsappReminders?: boolean },
    repo: Repository<QciOpenEventRegistration> = this.regRepo,
  ) {
    const row = {
      eventId,
      studentUserId: user.id,
      status: 'registered',
      isLead: Boolean(opts.isLead),
      consent: opts.consent,
      whatsappReminders: Boolean(opts.whatsappReminders),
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

  private async loadAsFaculty(viewer: Viewer, id: string) {
    const event = await this.loadEvent(id);
    const email = await this.viewerEmail(viewer);
    if (
      !event.facultyEmail ||
      event.facultyEmail !== email ||
      event.stage === 'draft'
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
