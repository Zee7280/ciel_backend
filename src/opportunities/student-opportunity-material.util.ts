/**
 * What a faculty supervisor (and a linked partner) actually approved on a student-created
 * opportunity: the host organisation, the site, the scope, the dates and the hours. When any of
 * these change after an approval, that approval no longer covers the opportunity, so the edit
 * goes back to the faculty (and then the partner). Contact details (names, phones, a corrected
 * email address), the title and the free-text description are not part of it: fixing a typo
 * keeps the faculty approval.
 *
 * Pure and order-insensitive, so the same listing re-saved by the wizard (which re-sends the
 * whole form, with empty strings for blank fields) always gives the same signature.
 */

type Rec = Record<string, unknown>;

const rec = (v: unknown): Rec =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {};

/** Trimmed, lower-case, single-spaced text ('' for anything that is not text or a number). */
const norm = (v: unknown): string =>
  typeof v === 'string'
    ? v.trim().replace(/\s+/g, ' ').toLowerCase()
    : typeof v === 'number' && Number.isFinite(v)
      ? String(v)
      : '';

const firstNorm = (...vals: unknown[]): string => {
  for (const v of vals) {
    const s = norm(v);
    if (s) return s;
  }
  return '';
};

/** A whole number from a number or numeric text; '' when absent or not a number. */
const num = (v: unknown): string => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v.trim())))
    return String(Number(v.trim()));
  return '';
};

/** yyyy-mm-dd when the value starts with one, else the normalised text. */
const day = (v: unknown): string => {
  const s = norm(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : s;
};

const sortedList = (v: unknown): string[] =>
  Array.isArray(v)
    ? [...new Set(v.map(norm).filter(Boolean))].sort()
    : norm(v)
      ? [norm(v)]
      : [];

export type StudentMaterialFields = {
  executing_context?: unknown;
  partner_organization?: unknown;
  external_partner_collaboration?: unknown;
  supervision?: unknown;
  mode?: unknown;
  location?: unknown;
  types?: unknown;
  participation_scope?: unknown;
  timeline?: unknown;
};

/** The host organisation's name, wherever the wizard (or an older version of it) stored it. */
export function hostOrganisationKey(opp: StudentMaterialFields): string {
  const ctx = rec(opp.executing_context);
  const sup = rec(opp.supervision);
  return firstNorm(
    rec(opp.partner_organization).organization_name,
    rec(opp.external_partner_collaboration).organization_name,
    rec(ctx.partner).organization_name,
    sup.partner_org_name,
    sup.external_partner_org_name,
  );
}

export function studentOpportunityMaterialSignature(
  opp: StudentMaterialFields,
): string {
  const ctx = rec(opp.executing_context);
  const loc = rec(opp.location);
  const scope = rec(opp.participation_scope);
  const timeline = rec(opp.timeline);
  const independent = rec(ctx.independent_community_activity);
  return JSON.stringify({
    host: {
      kind: norm(ctx.type),
      organisation: hostOrganisationKey(opp),
    },
    site: {
      mode: norm(opp.mode),
      city: norm(loc.city),
      venue: norm(loc.venue),
      pin: norm(loc.pin),
      description: norm(independent.activity_site_description),
    },
    scope: {
      types: sortedList(opp.types),
      seats: num(timeline.volunteers_required),
      rule: norm(scope.rule),
      // department_restriction is canonical; `departments` is a legacy flat key on old rows.
      departments: sortedList(
        rec(scope.department_restriction).departments ?? scope.departments,
      ),
    },
    dates: {
      kind: norm(timeline.type),
      start: day(timeline.start_date),
      end: day(timeline.end_date),
    },
    hours: num(timeline.expected_hours),
  });
}
