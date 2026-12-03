import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CII_V45_RUBRIC_VERSION } from './cii-v4-5.constants';
import {
  CII_R3_FORMAT_MIGRATION_ID,
  type CiiR3MigrationRow,
  planCiiR3FormatMigration,
  publishedScoreChange,
} from './cii-r3-format-migration.util';

export type CiiR3MigrationMode = 'apply' | 'dry-run' | 'off';

export interface CiiR3MigrationSummary {
  mode: CiiR3MigrationMode;
  scanned: number;
  migrated: { legacy: number; relabel: number };
  /** Rows left as they are, by reason (not eligible, already done, no score...). */
  skipped: Record<string, number>;
  /** Rows a plan was built for but not written: the published score / badge check failed. */
  refused: Record<string, number>;
  /** Rows changed by someone else between the read and the write (picked up next boot). */
  raced: number;
  /** Legacy rows whose unapproved analyser draft was set aside for the approved score. */
  draftsSetAside: number;
  stoppedEarly: boolean;
}

/** `CII_R3_FORMAT_MIGRATION` = apply (default) | dry-run | off. Never runs under Jest. */
export function ciiR3MigrationMode(
  env: NodeJS.ProcessEnv = process.env,
): CiiR3MigrationMode {
  const raw = String(env.CII_R3_FORMAT_MIGRATION ?? '')
    .trim()
    .toLowerCase();
  if (raw === 'off' || raw === 'dry-run' || raw === 'apply') return raw;
  return env.NODE_ENV === 'test' || env.JEST_WORKER_ID ? 'off' : 'apply';
}

/** Stable key for `pg_try_advisory_lock` (one instance migrates; the others skip). */
const ADVISORY_LOCK_KEY = 704_219_351;
const PAGE = 100;
const TIME_BUDGET_MS = 20_000;

/** Cheap superset of the rows the plan may act on; the plan decides per row. */
const CANDIDATES_SQL = `
  FROM student_reports
  WHERE ("ciiV45" IS NULL OR "ciiV45"->'legacyMigration' IS NULL)
    AND (
      (("ciiV45Lock"->>'locked') = 'true'
        AND COALESCE("ciiV45"->>'rubricVersion', '') <> '${CII_V45_RUBRIC_VERSION}')
      OR (
        "ciiV45Lock" IS NULL
        AND section11 IS NOT NULL
        AND lower(COALESCE(status, '')) <> 'closed'
        AND lower(COALESCE(faculty_status, '')) IN ('approved', 'verified', 'not_applicable', 'not_required')
        AND (lower(COALESCE(admin_status, '')) IN ('approved', 'verified')
             OR lower(COALESCE(status, '')) IN ('approved', 'verified'))
      )
    )`;

type DbRow = CiiR3MigrationRow & { v45h: string; lockh: string };

/**
 * Moves already-approved reports into the R3 CII record format on boot (see
 * `cii-r3-format-migration.util.ts`). No AI call, no score change: every write is re-checked
 * against the published score readers and is compare-and-set on the exact JSON it was built from.
 * Idempotent: migrated rows carry `legacyMigration` and are never selected again. Never throws.
 */
@Injectable()
export class CiiR3FormatMigrationService implements OnApplicationBootstrap {
  private readonly logger = new Logger('CiiR3FormatMigration');

  constructor(private readonly dataSource: DataSource) {}

  async onApplicationBootstrap(): Promise<void> {
    const mode = ciiR3MigrationMode();
    if (mode === 'off') return;
    await this.run(mode);
  }

  async run(
    mode: Exclude<CiiR3MigrationMode, 'off'>,
    opts: {
      timeBudgetMs?: number;
      now?: () => Date;
      /** Only these reports (a scoped manual run / tests); default is every candidate. */
      ids?: string[];
    } = {},
  ): Promise<CiiR3MigrationSummary> {
    const summary: CiiR3MigrationSummary = {
      mode,
      scanned: 0,
      migrated: { legacy: 0, relabel: 0 },
      skipped: {},
      refused: {},
      raced: 0,
      draftsSetAside: 0,
      stoppedEarly: false,
    };
    const runner = this.dataSource.createQueryRunner();
    let locked = false;
    try {
      await runner.connect();
      const scope = opts.ids ? ' AND id = ANY($1::uuid[])' : '';
      const scopeArgs = opts.ids ? [opts.ids] : [];
      const [{ n }] = (await runner.query(
        `SELECT count(*)::int AS n ${CANDIDATES_SQL}${scope}`,
        scopeArgs,
      )) as Array<{ n: number }>;
      if (!n) return summary; // fast path once everything is migrated

      const [{ ok }] = (await runner.query(
        'SELECT pg_try_advisory_lock($1) AS ok',
        [ADVISORY_LOCK_KEY],
      )) as Array<{ ok: boolean }>;
      if (!ok) return summary; // another instance is on it
      locked = true;

      const started = Date.now();
      const budget = opts.timeBudgetMs ?? TIME_BUDGET_MS;
      const now = () => (opts.now ? opts.now() : new Date()).toISOString();
      let afterId = '00000000-0000-0000-0000-000000000000';
      for (;;) {
        if (Date.now() - started > budget) {
          summary.stoppedEarly = true;
          break;
        }
        const rows = (await runner.query(
          `SELECT id, status, faculty_status, admin_status,
                  admin_approved_at AS "adminApprovedAt",
                  admin_reviewed_at AS "adminReviewedAt",
                  admin_reviewed_by AS "adminReviewedBy",
                  section11, "ciiV45", "ciiV45Lock",
                  md5(COALESCE("ciiV45"::text, '')) AS v45h,
                  md5(COALESCE("ciiV45Lock"::text, '')) AS lockh
           ${CANDIDATES_SQL}${opts.ids ? ' AND id = ANY($2::uuid[])' : ''} AND id > $1
           ORDER BY id LIMIT ${PAGE}`,
          [afterId, ...scopeArgs],
        )) as DbRow[];
        if (!rows.length) break;
        afterId = rows[rows.length - 1].id;
        for (const row of rows) {
          summary.scanned += 1;
          await this.migrateOne(runner, row, mode, now(), summary);
        }
      }
    } catch (err) {
      this.logger.warn(
        `CII R3 format migration did not finish (${(err as Error)?.message ?? err}); it resumes on the next boot.`,
      );
    } finally {
      if (locked) {
        await runner
          .query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY])
          .catch(() => undefined);
      }
      await runner.release().catch(() => undefined);
    }
    if (
      summary.scanned &&
      (mode === 'dry-run' ||
        summary.migrated.legacy ||
        summary.migrated.relabel ||
        Object.keys(summary.refused).length)
    ) {
      this.logger.log(
        `${CII_R3_FORMAT_MIGRATION_ID} (${mode}): ${JSON.stringify(summary)}`,
      );
    }
    return summary;
  }

  private async migrateOne(
    runner: ReturnType<DataSource['createQueryRunner']>,
    row: DbRow,
    mode: Exclude<CiiR3MigrationMode, 'off'>,
    now: string,
    summary: CiiR3MigrationSummary,
  ): Promise<void> {
    const bump = (m: Record<string, number>, k: string) => {
      m[k] = (m[k] ?? 0) + 1;
    };
    try {
      const plan = planCiiR3FormatMigration(row, now);
      if (plan.kind === 'skip') {
        bump(summary.skipped, plan.reason);
        return;
      }
      const problem = publishedScoreChange(row, plan);
      if (problem) {
        bump(summary.refused, problem.replace(/\(.*\)/, '').trim());
        this.logger.warn(`Report ${row.id} left as it is: ${problem}.`);
        return;
      }
      if (mode === 'apply') {
        const result = (await runner.query(
          `UPDATE student_reports
              SET "ciiV45" = $2::jsonb, "ciiV45Lock" = $3::jsonb
            WHERE id = $1
              AND md5(COALESCE("ciiV45"::text, '')) = $4
              AND md5(COALESCE("ciiV45Lock"::text, '')) = $5
              AND status IS NOT DISTINCT FROM $6
              AND admin_status IS NOT DISTINCT FROM $7
              AND faculty_status IS NOT DISTINCT FROM $8`,
          [
            row.id,
            JSON.stringify(plan.ciiV45),
            JSON.stringify(plan.ciiV45Lock),
            row.v45h,
            row.lockh,
            row.status ?? null,
            row.admin_status ?? null,
            row.faculty_status ?? null,
          ],
        )) as [unknown, number] | unknown[];
        const affected = Array.isArray(result) ? Number(result[1] ?? 0) : 0;
        if (!affected) {
          summary.raced += 1;
          return;
        }
      }
      summary.migrated[plan.kind] += 1;
      if (plan.kind === 'legacy' && row.ciiV45) summary.draftsSetAside += 1;
    } catch (err) {
      bump(summary.refused, 'error');
      this.logger.warn(
        `Report ${row.id} not migrated: ${(err as Error)?.message ?? err}`,
      );
    }
  }
}
