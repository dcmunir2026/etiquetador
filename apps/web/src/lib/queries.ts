/**
 * Read models for the views.
 *
 * Each exported function returns exactly what one screen needs. Aggregates
 * (discrepancies, kappa, progress) are computed from `annotations` rather
 * than stored, so they never drift from the underlying data.
 */

import { and, asc, count, desc, eq, inArray, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { DEFAULT_QUAL_THRESHOLD, DEFAULT_THRESHOLD, getProjectThreshold } from './threshold';

/**
 * Status priority for the annotator's queue. Lower number = picked first.
 * The annotator must stay on a package they are already working on (in_progress)
 * — otherwise saving an answer would silently switch their context to a brand
 * new package. New packages come next (assigned), then re-do after validation
 * (returned). Submitted is out of the annotator's hands.
 */
const PACKAGE_QUEUE_PRIORITY: Record<string, number> = {
  in_progress: 0,
  assigned: 1,
  returned: 2,
  submitted: 3,
};

/**
 * Sort an annotator's package assignments so the one they should work on next
 * comes first. Ties are broken by package code so the order is deterministic.
 */
function orderByQueuePriority(
  packageStatus: AnyPgColumn,
  packageCode: AnyPgColumn,
) {
  return [
    sql`case ${packageStatus}
          when 'in_progress' then 0
          when 'assigned'    then 1
          when 'returned'    then 2
          when 'submitted'   then 3
          else 4 end`,
    asc(packageCode),
  ];
}
import { getDb } from '@/db/client';
import {
  annotations, corpusUploads, dimensionDependencies, dimensionValues, dimensions,
  fragments, intensityScales, invitationTokens, packageAssignments,
  packageFragments, packages, projectMembers, projectTaxonomies, projects,
  qualClosures, qualCorrections, qualValidations, segmentationConfigs, taxonomies,
  taxonomyDimensions, teamMembers, teams, users,
} from '@/db/schema';
import { isComplete, type CascadeDimension } from './cascade';
import { mustWorkOnlyDiscrepant, type DiscrepancyRole } from './discrepancy';
import { computeDiscrepancies, fleissKappa, type RatingRow } from './metrics';
import {
  buildTeamComparison, type ComparisonRow, type DimensionComparison,
} from './teamComparison';
import { isUploadDeletable, lockedUploadPackages } from './uploads';
import { computeQualBreakdown, type QualBreakdown, type QualReview } from './qualDiscrepancy';

// ─── Catalogue ───────────────────────────────────────────────────────

export type DimensionRow = CascadeDimension & {
  status: string;
  shortDescription: string | null;
  longDescription: string | null;
  // scaleId is null for free-text dimensions (and pre-1.0 rows where the
  // scale column had no default). Needed by the edit modal to preselect
  // the right option in the scale <select>; without it the modal would
  // have to fall back to a brittle "first matching kind" heuristic.
  scaleId: string | null;
  scaleName: string | null;
  scaleKind: string | null;
  createdByName: string | null;
  createdAt: Date;
  taxonomyCount: number;
  projectCount: number;
  annotationCount: number;
  dependencyLabel: string | null;
  parentName: string | null;
};

/** Every dimension with its values, scale, dependency and usage counts. */
export async function getDimensionCatalog(): Promise<DimensionRow[]> {
  const db = getDb();

  const [dimRows, valueRows, depRows, taxCounts, annCounts, projCounts] = await Promise.all([
    db.select({ d: dimensions, scale: intensityScales, creator: users })
      .from(dimensions)
      .leftJoin(intensityScales, eq(intensityScales.id, dimensions.scaleId))
      .leftJoin(users, eq(users.id, dimensions.createdBy))
      .orderBy(asc(dimensions.name)),
    db.select().from(dimensionValues).orderBy(asc(dimensionValues.order)),
    db.select({ dep: dimensionDependencies, parent: dimensions })
      .from(dimensionDependencies)
      .leftJoin(dimensions, eq(dimensions.id, dimensionDependencies.dependsOnId)),
    db.select({ dimensionId: taxonomyDimensions.dimensionId, c: count() })
      .from(taxonomyDimensions).groupBy(taxonomyDimensions.dimensionId),
    db.select({ dimensionId: annotations.dimensionId, c: count() })
      .from(annotations).groupBy(annotations.dimensionId),
    db.select({ dimensionId: taxonomyDimensions.dimensionId, projectId: projectTaxonomies.projectId })
      .from(taxonomyDimensions)
      .innerJoin(projectTaxonomies, eq(projectTaxonomies.taxonomyId, taxonomyDimensions.taxonomyId)),
  ]);

  const valuesByDim = new Map<string, string[]>();
  for (const v of valueRows) {
    const bucket = valuesByDim.get(v.dimensionId) ?? [];
    bucket.push(v.label);
    valuesByDim.set(v.dimensionId, bucket);
  }
  const depByDim = new Map(depRows.map((r) => [r.dep.dimensionId, r]));
  const taxCountBy = new Map(taxCounts.map((r) => [r.dimensionId, Number(r.c)]));
  const annCountBy = new Map(annCounts.map((r) => [r.dimensionId, Number(r.c)]));
  const projectsByDim = new Map<string, Set<string>>();
  for (const r of projCounts) {
    const set = projectsByDim.get(r.dimensionId) ?? new Set();
    set.add(r.projectId);
    projectsByDim.set(r.dimensionId, set);
  }

  return dimRows.map(({ d, scale, creator }) => {
    const dep = depByDim.get(d.id);
    return {
      id: d.id,
      name: d.name,
      slug: d.slug,
      kind: d.kind,
      status: d.status,
      shortDescription: d.shortDescription,
      longDescription: d.longDescription,
      scaleId: d.scaleId,
      scaleName: scale?.name ?? null,
      scaleKind: scale?.kind ?? null,
      values: valuesByDim.get(d.id) ?? [],
      dependency: dep
        ? {
            parentId: dep.dep.dependsOnId,
            operator: dep.dep.operator,
            values: JSON.parse(dep.dep.values) as string[],
            label: dep.dep.label,
          }
        : null,
      dependencyLabel: dep?.dep.label ?? null,
      parentName: dep?.parent?.name ?? null,
      createdByName: creator?.name ?? creator?.email ?? null,
      createdAt: d.createdAt,
      taxonomyCount: taxCountBy.get(d.id) ?? 0,
      projectCount: projectsByDim.get(d.id)?.size ?? 0,
      annotationCount: annCountBy.get(d.id) ?? 0,
    };
  });
}

export type TaxonomyRow = {
  id: string;
  name: string;
  slug: string;
  shortDescription: string | null;
  color: string | null;
  status: string;
  createdByName: string | null;
  createdAt: Date;
  dimensions: Array<{ id: string; name: string; kind: string }>;
  projectIds: string[];
};

export async function getTaxonomyCatalog(): Promise<TaxonomyRow[]> {
  const db = getDb();
  const [taxRows, links, assignments] = await Promise.all([
    db.select({ t: taxonomies, creator: users })
      .from(taxonomies)
      .leftJoin(users, eq(users.id, taxonomies.createdBy))
      .orderBy(asc(taxonomies.name)),
    db.select({ taxonomyId: taxonomyDimensions.taxonomyId, d: dimensions })
      .from(taxonomyDimensions)
      .innerJoin(dimensions, eq(dimensions.id, taxonomyDimensions.dimensionId))
      .orderBy(asc(taxonomyDimensions.order)),
    db.select().from(projectTaxonomies),
  ]);

  const dimsByTax = new Map<string, Array<{ id: string; name: string; kind: string }>>();
  for (const l of links) {
    const bucket = dimsByTax.get(l.taxonomyId) ?? [];
    bucket.push({ id: l.d.id, name: l.d.name, kind: l.d.kind });
    dimsByTax.set(l.taxonomyId, bucket);
  }
  const projectsByTax = new Map<string, string[]>();
  for (const a of assignments) {
    const bucket = projectsByTax.get(a.taxonomyId) ?? [];
    bucket.push(a.projectId);
    projectsByTax.set(a.taxonomyId, bucket);
  }

  return taxRows.map(({ t, creator }) => ({
    id: t.id,
    name: t.name,
    slug: t.slug,
    shortDescription: t.shortDescription,
    color: t.color,
    status: t.status,
    createdByName: creator?.name ?? creator?.email ?? null,
    createdAt: t.createdAt,
    dimensions: dimsByTax.get(t.id) ?? [],
    projectIds: projectsByTax.get(t.id) ?? [],
  }));
}

export async function getScales() {
  const db = getDb();
  return db.select().from(intensityScales).orderBy(asc(intensityScales.name));
}

// ─── Project dimensions (through its taxonomies) ─────────────────────

/** The dimensions an annotator will actually see in a given project. */
export async function getProjectDimensions(projectId: string): Promise<DimensionRow[]> {
  const db = getDb();
  const taxIds = (await db.select({ id: projectTaxonomies.taxonomyId })
    .from(projectTaxonomies).where(eq(projectTaxonomies.projectId, projectId))).map((r) => r.id);
  if (taxIds.length === 0) return [];

  const links = await db.select({ id: taxonomyDimensions.dimensionId, order: taxonomyDimensions.order })
    .from(taxonomyDimensions).where(inArray(taxonomyDimensions.taxonomyId, taxIds));
  if (links.length === 0) return [];

  // A dimension can reach the project through more than one taxonomy; the
  // lowest position wins so the order stays stable whichever one it came by.
  const orderOf = new Map<string, number>();
  for (const l of links) {
    const seen = orderOf.get(l.id);
    if (seen === undefined || l.order < seen) orderOf.set(l.id, l.order);
  }

  const all = await getDimensionCatalog();
  return all
    .filter((d) => orderOf.has(d.id) && d.status === 'active')
    // Name breaks ties, so dimensions never reordered keep their old listing.
    .sort((a, b) => (orderOf.get(a.id)! - orderOf.get(b.id)!) || a.name.localeCompare(b.name, 'es'));
}

// ─── Dashboard ───────────────────────────────────────────────────────

export type ProjectSummary = {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  status: string;
  createdAt: Date;
  fragmentCount: number;
  annotatedCount: number;
  memberCount: number;
  teamCount: number;
  progress: number;
  kappa: number | null;
};

export async function getDashboard(): Promise<{ projects: ProjectSummary[]; totals: {
  activeProjects: number; fragments: number; annotators: number; teams: number; kappa: number | null;
} }> {
  const db = getDb();
  const [projectRows, fragCounts, memberCounts, teamCounts, annotatedCounts] = await Promise.all([
    db.select().from(projects).orderBy(desc(projects.createdAt)),
    db.select({ projectId: fragments.projectId, c: count() }).from(fragments).groupBy(fragments.projectId),
    db.select({ projectId: projectMembers.projectId, c: count() }).from(projectMembers).groupBy(projectMembers.projectId),
    db.select({ projectId: teams.projectId, c: count() }).from(teams).groupBy(teams.projectId),
    db.select({ projectId: fragments.projectId, c: sql<number>`count(distinct ${annotations.fragmentId})` })
      .from(annotations)
      .innerJoin(fragments, eq(fragments.id, annotations.fragmentId))
      .groupBy(fragments.projectId),
  ]);

  const fragBy = new Map(fragCounts.map((r) => [r.projectId, Number(r.c)]));
  const memberBy = new Map(memberCounts.map((r) => [r.projectId, Number(r.c)]));
  const teamBy = new Map(teamCounts.map((r) => [r.projectId, Number(r.c)]));
  const annotatedBy = new Map(annotatedCounts.map((r) => [r.projectId, Number(r.c)]));

  const summaries: ProjectSummary[] = [];
  for (const p of projectRows) {
    const total = fragBy.get(p.id) ?? 0;
    const done = annotatedBy.get(p.id) ?? 0;
    summaries.push({
      id: p.id, name: p.name, slug: p.slug, description: p.description,
      status: p.status, createdAt: p.createdAt,
      fragmentCount: total,
      annotatedCount: done,
      memberCount: memberBy.get(p.id) ?? 0,
      teamCount: teamBy.get(p.id) ?? 0,
      progress: total ? done / total : 0,
      kappa: null,
    });
  }

  // Global kappa across every project that has comparable annotations.
  const allRatings = await db.select({
    fragmentId: annotations.fragmentId, dimensionId: annotations.dimensionId,
    userId: annotations.userId, value: annotations.value, skipped: annotations.skipped,
  }).from(annotations);
  const freeText = await freeTextDimensionIds();
  const report = computeDiscrepancies(allRatings as RatingRow[], freeText);

  const totalAnnotators = await db.select({ c: sql<number>`count(distinct ${annotations.userId})` }).from(annotations);

  return {
    projects: summaries,
    totals: {
      activeProjects: projectRows.filter((p) => p.status === 'active').length,
      fragments: Array.from(fragBy.values()).reduce((a, b) => a + b, 0),
      annotators: Number(totalAnnotators[0]?.c ?? 0),
      teams: Array.from(teamBy.values()).reduce((a, b) => a + b, 0),
      kappa: report.overallKappa,
    },
  };
}

/** Free-text dimensions are excluded from every agreement statistic. */
export async function freeTextDimensionIds(): Promise<Set<string>> {
  const db = getDb();
  const rows = await db.select({ id: dimensions.id })
    .from(dimensions).where(eq(dimensions.kind, 'free-text'));
  return new Set(rows.map((r) => r.id));
}

// ─── Teams, packages, roles ──────────────────────────────────────────

export type TeamRow = {
  id: string;
  name: string;
  groupSize: number;
  consensusMetric: string;
  members: Array<{ id: string; name: string; email: string; color: string | null }>;
};

export async function getTeams(projectId: string): Promise<TeamRow[]> {
  const db = getDb();
  const teamRows = await db.select().from(teams).where(eq(teams.projectId, projectId)).orderBy(asc(teams.name));
  if (teamRows.length === 0) return [];
  const memberRows = await db.select({ teamId: teamMembers.teamId, u: users })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(inArray(teamMembers.teamId, teamRows.map((t) => t.id)));

  const byTeam = new Map<string, TeamRow['members']>();
  for (const m of memberRows) {
    const bucket = byTeam.get(m.teamId) ?? [];
    bucket.push({ id: m.u.id, name: m.u.name ?? m.u.email, email: m.u.email, color: m.u.avatarColor });
    byTeam.set(m.teamId, bucket);
  }
  return teamRows.map((t) => ({
    id: t.id, name: t.name, groupSize: t.groupSize, consensusMetric: t.consensusMetric,
    members: byTeam.get(t.id) ?? [],
  }));
}

export type InvitationState = 'accepted' | 'pending' | 'no_password' | 'never';

export type MemberRow = {
  id: string; name: string; email: string; color: string | null;
  /** All roles the person carries in this project. A user can wear more
   *  than one hat (e.g. annotator + validador_cualitativo); the UI shows
   *  one chip per role. Superadmin is intentionally not in this list — it
   *  is the global `users.is_super_admin` flag, surfaced separately. */
  roles: string[];
  isSuperAdmin: boolean; teamNames: string[];
  invitationState: InvitationState;
  pendingInviteExpiresAt: Date | null;
  deletedAt: Date | null;
};

/**
 * Per-project member list with their current invitation state.
 *
 * State is derived from the latest `invitation_tokens` row for this user
 * in this project, plus whether they have ever set a password:
 *   - `accepted`   — redeemed at least one token (signed in at some point).
 *   - `pending`    — there is an un-redeemed, unexpired token AND no
 *                    password yet. Admin can re-send the magic link.
 *   - `no_password`— never accepted an invitation (no password), and no
 *                    live token to send again. The seed/legacy state.
 *   - `never`      — has a password but never went through the invite
 *                    flow (e.g. seeded user). The default for active
 *                    accounts that joined before invitations existed.
 *
 * A user can have multiple roles in the project; we aggregate the
 * `project_members` rows by user before joining the invitation/team data
 * so each MemberRow carries the full set of roles for that person.
 */
export async function getProjectMembers(projectId: string): Promise<MemberRow[]> {
  const db = getDb();
  const rows = await db.select({ m: projectMembers, u: users })
    .from(projectMembers)
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .where(eq(projectMembers.projectId, projectId))
    .orderBy(asc(users.name));

  // Roll every (userId → role) into one entry per person. The user table
  // is sorted by name above, so the first role we see is the first row
  // of that person — we keep insertion order to make the chip rendering
  // match the order the admin set in the dialog.
  const rolesByUser = new Map<string, string[]>();
  for (const { m, u } of rows) {
    const bucket = rolesByUser.get(u.id) ?? [];
    bucket.push(m.role);
    rolesByUser.set(u.id, bucket);
  }

  const userIds = rows.map((r) => u_safe_id(r));
  const tokenRows = userIds.length === 0
    ? []
    : await db.select({
        userId: invitationTokens.userId,
        expiresAt: invitationTokens.expiresAt,
        usedAt: invitationTokens.usedAt,
        createdAt: invitationTokens.createdAt,
      })
        .from(invitationTokens)
        .where(and(
          eq(invitationTokens.projectId, projectId),
          inArray(invitationTokens.userId, userIds),
        ))
        .orderBy(desc(invitationTokens.createdAt));

  // Latest token per user (rows are pre-sorted desc by createdAt).
  const latestByUser = new Map<string, typeof tokenRows[number]>();
  for (const t of tokenRows) {
    if (!latestByUser.has(t.userId)) latestByUser.set(t.userId, t);
  }

  const teamRows = await db.select({ userId: teamMembers.userId, teamName: teams.name })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(eq(teams.projectId, projectId));

  const teamsByUser = new Map<string, string[]>();
  for (const t of teamRows) {
    const bucket = teamsByUser.get(t.userId) ?? [];
    bucket.push(t.teamName);
    teamsByUser.set(t.userId, bucket);
  }

  const now = Date.now();
  // Deduplicate users: one MemberRow per person. `rows` carries one entry
  // per role, so without this we'd render duplicate rows.
  const seen = new Set<string>();
  const out: MemberRow[] = [];
  for (const { u } of rows) {
    if (seen.has(u.id)) continue;
    seen.add(u.id);

    const latest = latestByUser.get(u.id);
    let state: InvitationState;
    let pendingExpiry: Date | null = null;
    if (u.passwordHash) {
      state = latest?.usedAt ? 'accepted' : 'never';
    } else if (latest && !latest.usedAt && latest.expiresAt.getTime() > now) {
      state = 'pending';
      pendingExpiry = latest.expiresAt;
    } else {
      state = 'no_password';
    }
    out.push({
      id: u.id, name: u.name ?? u.email, email: u.email, color: u.avatarColor,
      roles: rolesByUser.get(u.id) ?? [],
      isSuperAdmin: u.isSuperAdmin,
      teamNames: teamsByUser.get(u.id) ?? [],
      invitationState: state,
      pendingInviteExpiresAt: pendingExpiry,
      deletedAt: u.deletedAt ?? null,
    });
  }
  return out;
}

// Local helper: keeps the destructuring above compact and typed.
function u_safe_id(r: { u: { id: string } }): string { return r.u.id; }

export type PackageRow = {
  id: string; code: string; status: string; version: number; returnCount: number;
  isMirror: boolean; notes: string | null;
  teamId: string | null; teamName: string | null; groupSize: number;
  fragmentCount: number;
  assignments: Array<{ userId: string; name: string; color: string | null; status: string; version: number; isLead: boolean }>;
};

export async function getPackages(projectId: string): Promise<PackageRow[]> {
  const db = getDb();
  const pkgRows = await db.select({ p: packages, t: teams })
    .from(packages)
    .leftJoin(teams, eq(teams.id, packages.teamId))
    .where(eq(packages.projectId, projectId))
    .orderBy(asc(packages.code));
  if (pkgRows.length === 0) return [];

  const ids = pkgRows.map((r) => r.p.id);
  const [fragCounts, assignRows] = await Promise.all([
    db.select({ packageId: packageFragments.packageId, c: count() })
      .from(packageFragments).where(inArray(packageFragments.packageId, ids))
      .groupBy(packageFragments.packageId),
    db.select({ a: packageAssignments, u: users })
      .from(packageAssignments)
      .innerJoin(users, eq(users.id, packageAssignments.userId))
      .where(inArray(packageAssignments.packageId, ids))
      .orderBy(desc(packageAssignments.isLead)),
  ]);

  const fragBy = new Map(fragCounts.map((r) => [r.packageId, Number(r.c)]));
  const assignBy = new Map<string, PackageRow['assignments']>();
  for (const { a, u } of assignRows) {
    const bucket = assignBy.get(a.packageId) ?? [];
    bucket.push({
      userId: u.id, name: u.name ?? u.email, color: u.avatarColor,
      status: a.status, version: a.version, isLead: a.isLead,
    });
    assignBy.set(a.packageId, bucket);
  }

  return pkgRows.map(({ p, t }) => ({
    id: p.id, code: p.code, status: p.status, version: p.version, returnCount: p.returnCount,
    isMirror: p.isMirror, notes: p.notes,
    teamId: p.teamId, teamName: t?.name ?? null, groupSize: t?.groupSize ?? 0,
    fragmentCount: fragBy.get(p.id) ?? 0,
    assignments: assignBy.get(p.id) ?? [],
  }));
}

// ─── Ratings helper ──────────────────────────────────────────────────

async function ratingsForPackages(packageIds: string[]): Promise<RatingRow[]> {
  if (packageIds.length === 0) return [];
  const db = getDb();
  const rows = await db.select({
    fragmentId: annotations.fragmentId, dimensionId: annotations.dimensionId,
    userId: annotations.userId, value: annotations.value, skipped: annotations.skipped,
  }).from(annotations).where(inArray(annotations.packageId, packageIds));
  return rows as RatingRow[];
}

// ─── Quantitative validation ─────────────────────────────────────────

export type TeamValidationRow = {
  teamId: string; teamName: string; members: string[];
  packageId: string | null; packageCode: string | null;
  fragmentTotal: number; fragmentDone: number; progress: number;
  discrepantFragments: number; comparableFragments: number;
  disagreedRatings: number; comparableRatings: number;
  /** Rating-level disagreement — the figure the threshold is applied to. */
  errorRate: number | null;
  status: 'progress' | 'ok' | 'fail';
  /** Project-wide threshold (fraction, e.g. 0.12 = 12%) used for `status`. */
  threshold: number;
  kappa: number | null;
  byDimension: Array<{ dimensionId: string; name: string; pct: number; disagreed: number; comparable: number }>;
};

/** Per-team agreement, recomputed from annotations on every request. */
export async function getTeamValidations(projectId: string): Promise<TeamValidationRow[]> {
  const db = getDb();
  const [teamRows, pkgRows, dimRows, freeText, threshold] = await Promise.all([
    getTeams(projectId),
    getPackages(projectId),
    db.select({ id: dimensions.id, name: dimensions.name }).from(dimensions),
    freeTextDimensionIds(),
    getProjectThreshold(projectId),
  ]);
  const dimName = new Map(dimRows.map((d) => [d.id, d.name]));

  const out: TeamValidationRow[] = [];
  for (const team of teamRows) {
    const pkg = pkgRows.find((p) => p.teamId === team.id) ?? null;
    const ratings = pkg ? await ratingsForPackages([pkg.id]) : [];
    const report = computeDiscrepancies(ratings, freeText);

    const fragmentTotal = pkg?.fragmentCount ?? 0;
    const fragmentDone = new Set(ratings.map((r) => r.fragmentId)).size;
    const errorRate = report.comparableRatings ? report.ratingPct : null;

    // A package is only judged once every annotator has submitted.
    const allSubmitted = (pkg?.assignments.length ?? 0) > 0
      && pkg!.assignments.every((a) => a.status === 'submitted');
    const status: TeamValidationRow['status'] = !allSubmitted
      ? 'progress'
      : (errorRate ?? 0) < threshold ? 'ok' : 'fail';

    out.push({
      teamId: team.id, teamName: team.name, members: team.members.map((m) => m.name),
      packageId: pkg?.id ?? null, packageCode: pkg?.code ?? null,
      fragmentTotal, fragmentDone,
      progress: fragmentTotal ? fragmentDone / fragmentTotal : 0,
      discrepantFragments: report.discrepantFragments,
      comparableFragments: report.comparableFragments,
      disagreedRatings: report.disagreedRatings,
      comparableRatings: report.comparableRatings,
      errorRate, status, threshold,
      kappa: report.overallKappa,
      byDimension: report.byDimension.map((d) => ({
        dimensionId: d.dimensionId, name: dimName.get(d.dimensionId) ?? '—',
        pct: d.pct, disagreed: d.disagreed, comparable: d.comparable,
      })),
    });
  }
  return out;
}

/** Project-wide discrepancy threshold above which a package is returned. */
export const DEFAULT_DISCREPANCY_THRESHOLD = DEFAULT_THRESHOLD;

// ─── Project settings (admin view) ─────────────────────────────────

export type ProjectSettings = {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  status: 'active' | 'archived';
  /** Project-wide discrepancy threshold (fraction, e.g. 0.12 = 12%). */
  discrepancyThreshold: number;
  /** Qualitative counterpart (fraction, e.g. 0.12 = 12%). */
  qualDiscrepancyThreshold: number;
};

/**
 * Load the per-project settings for the new "Ajustes del proyecto"
 * view. The discrepancy thresholds are read here (not via
 * getProjectThreshold) so the view can show the values *and* persist
 * edits without two round trips; both paths go through the same
 * `projects.discrepancy_threshold` and `projects.qual_discrepancy_threshold`
 * columns.
 */
export async function getProjectSettings(projectId: string): Promise<ProjectSettings | null> {
  const db = getDb();
  const rows = await db.select({
    id: projects.id,
    name: projects.name,
    slug: projects.slug,
    description: projects.description,
    status: projects.status,
    threshold: projects.discrepancyThreshold,
    qualThreshold: projects.qualDiscrepancyThreshold,
  }).from(projects).where(eq(projects.id, projectId)).limit(1);
  const row = rows[0];
  if (!row) return null;
  const t = typeof row.threshold === 'string' ? Number(row.threshold) : row.threshold;
  const q = typeof row.qualThreshold === 'string' ? Number(row.qualThreshold) : row.qualThreshold;
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    status: row.status as ProjectSettings['status'],
    discrepancyThreshold: Number.isFinite(t) && t > 0 && t < 1 ? t : DEFAULT_THRESHOLD,
    qualDiscrepancyThreshold: Number.isFinite(q) && q > 0 && q < 1 ? q : DEFAULT_QUAL_THRESHOLD,
  };
}

// ─── Team discrepancies (fragment level) ─────────────────────────────

export type DiscrepantFragment = {
  fragmentId: string; index: number; question: string | null; text: string;
  dims: Array<{
    dimensionId: string; name: string;
    values: Record<string, string>;
    consensus: { value: string; agree: number; total: number };
  }>;
};

export async function getTeamDiscrepantFragments(teamId: string): Promise<DiscrepantFragment[]> {
  const db = getDb();
  // A team can carry more than one package (initial round + returned
  // ones). Aggregate across all of them so the modal lists every
  // fragment the team disagreed on, not just the first package.
  const pkgRows = await db.select({ id: packages.id })
    .from(packages).where(eq(packages.teamId, teamId));
  const pkgIds = pkgRows.map((r) => r.id);
  if (pkgIds.length === 0) return [];

  const [rows, dimRows, memberRows, freeText] = await Promise.all([
    db.select({
      a: annotations, f: fragments, u: users,
    }).from(annotations)
      .innerJoin(fragments, eq(fragments.id, annotations.fragmentId))
      .innerJoin(users, eq(users.id, annotations.userId))
      .where(inArray(annotations.packageId, pkgIds)),
    db.select({ id: dimensions.id, name: dimensions.name }).from(dimensions),
    db.select({ userId: teamMembers.userId }).from(teamMembers).where(eq(teamMembers.teamId, teamId)),
    freeTextDimensionIds(),
  ]);
  const dimName = new Map(dimRows.map((d) => [d.id, d.name]));
  const memberCount = memberRows.length;

  type Bucket = { fragment: typeof rows[number]['f']; dims: Map<string, Map<string, string>> };
  const byFragment = new Map<string, Bucket>();
  for (const { a, f, u } of rows) {
    if (freeText.has(a.dimensionId)) continue;
    let b = byFragment.get(f.id);
    if (!b) { b = { fragment: f, dims: new Map() }; byFragment.set(f.id, b); }
    const perDim = b.dims.get(a.dimensionId) ?? new Map<string, string>();
    perDim.set(u.name ?? u.email, a.skipped || a.value === null ? '—' : a.value);
    b.dims.set(a.dimensionId, perDim);
  }

  const out: DiscrepantFragment[] = [];
  let index = 0;
  for (const [fragmentId, b] of byFragment) {
    index++;
    const disagreeing: DiscrepantFragment['dims'] = [];
    for (const [dimensionId, perAnnotator] of b.dims) {
      const values = Array.from(perAnnotator.values());
      if (values.length < 2 || new Set(values).size === 1) continue;
      const counts = new Map<string, number>();
      for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
      let best = values[0] ?? ''; let bestCount = 0;
      for (const [v, c] of counts) if (c > bestCount) { best = v; bestCount = c; }
      disagreeing.push({
        dimensionId, name: dimName.get(dimensionId) ?? '—',
        values: Object.fromEntries(perAnnotator),
        consensus: { value: best, agree: bestCount, total: values.length },
      });
    }
    if (disagreeing.length === 0) continue;
    out.push({
      fragmentId, index, question: b.fragment.question, text: b.fragment.text,
      dims: disagreeing,
    });
  }
  return out.sort((a, b) => b.dims.length - a.dims.length);
}

/** Full per-annotator breakdown for one fragment (read-only modal). */
export async function getFragmentBreakdown(teamId: string, fragmentId: string) {
  const db = getDb();
  const [rows, dimRows] = await Promise.all([
    db.select({ a: annotations, u: users })
      .from(annotations)
      .innerJoin(users, eq(users.id, annotations.userId))
      .where(eq(annotations.fragmentId, fragmentId)),
    db.select({ id: dimensions.id, name: dimensions.name }).from(dimensions),
  ]);
  const memberRows = await db.select({ userId: teamMembers.userId })
    .from(teamMembers).where(eq(teamMembers.teamId, teamId));
  const memberIds = new Set(memberRows.map((m) => m.userId));
  const dimName = new Map(dimRows.map((d) => [d.id, d.name]));

  const annotators: string[] = [];
  const byDim = new Map<string, Record<string, string>>();
  for (const { a, u } of rows) {
    if (!memberIds.has(u.id)) continue;
    const label = u.name ?? u.email;
    if (!annotators.includes(label)) annotators.push(label);
    const rec = byDim.get(a.dimensionId) ?? {};
    rec[label] = a.skipped || a.value === null ? '—' : a.value;
    byDim.set(a.dimensionId, rec);
  }

  const [fragment] = await db.select().from(fragments).where(eq(fragments.id, fragmentId)).limit(1);
  const dims = Array.from(byDim.entries()).map(([dimensionId, values]) => {
    const list = Object.values(values);
    const counts = new Map<string, number>();
    for (const v of list) counts.set(v, (counts.get(v) ?? 0) + 1);
    let best = list[0] ?? ''; let bestCount = 0;
    for (const [v, c] of counts) if (c > bestCount) { best = v; bestCount = c; }
    return { dimensionId, name: dimName.get(dimensionId) ?? '—', values, consensus: best, agree: bestCount, total: list.length };
  });

  return { fragment, annotators, dims };
}

// ─── Tagging ─────────────────────────────────────────────────────────

/**
 * Which fragments of a package this user has left unfinished.
 *
 * Completeness follows the cascade, so it cannot be a COUNT in SQL: a
 * dimension only counts when its gate opened. Shared by the annotation
 * screen, the sidebar counter and the submit gate so the three agree.
 */
async function packageProgress(
  pkgId: string, userId: string, dims: DimensionRow[],
): Promise<{ answersByFragment: Map<string, Record<string, string>>; unfinished: number[] }> {
  const db = getDb();
  const cascadeDims: CascadeDimension[] = dims.map((d) => ({
    id: d.id, name: d.name, kind: d.kind, values: d.values, dependency: d.dependency,
  }));

  const [links, saved] = await Promise.all([
    db.select({ fragmentId: packageFragments.fragmentId })
      .from(packageFragments).where(eq(packageFragments.packageId, pkgId))
      .orderBy(asc(packageFragments.order)),
    db.select({
      fragmentId: annotations.fragmentId, dimensionId: annotations.dimensionId,
      value: annotations.value, skipped: annotations.skipped,
    }).from(annotations)
      .where(and(eq(annotations.packageId, pkgId), eq(annotations.userId, userId))),
  ]);

  const answersByFragment = new Map<string, Record<string, string>>();
  for (const a of saved) {
    const bucket = answersByFragment.get(a.fragmentId) ?? {};
    if (!a.skipped && a.value !== null) bucket[a.dimensionId] = a.value;
    answersByFragment.set(a.fragmentId, bucket);
  }

  const unfinished: number[] = [];
  for (const [i, link] of links.entries()) {
    if (!isComplete(cascadeDims, answersByFragment.get(link.fragmentId) ?? {})) unfinished.push(i);
  }
  return { answersByFragment, unfinished };
}

/**
 * Fragments finished out of the *next* package this user should work on, for
 * the sidebar counter. Null when they have no actionable package in this
 * project (no assignment, or every assignment is submitted / approved).
 */
export async function getTaggingProgress(
  projectId: string, userId: string,
): Promise<{ done: number; total: number } | null> {
  const db = getDb();
  if (!projectId || !userId) return null;

  const [assigned] = await db.select({ packageId: packages.id })
    .from(packageAssignments)
    .innerJoin(packages, eq(packages.id, packageAssignments.packageId))
    .where(and(
      eq(packageAssignments.userId, userId),
      eq(packages.projectId, projectId),
      // Submitted assignments are out of the annotator's hands: they belong
      // to the validator now. Returned packages flip the assignment back to
      // in_progress in `returnPackageToTeam`, so listing it here too is
      // enough — the CASE handles the package-level status.
      inArray(packageAssignments.status, ['assigned', 'in_progress']),
    ))
    .orderBy(...orderByQueuePriority(packageAssignments.status, packages.code))
    .limit(1);
  if (!assigned) return null;

  const dims = await getProjectDimensions(projectId);
  const links = await db.select({ c: count() }).from(packageFragments)
    .where(eq(packageFragments.packageId, assigned.packageId));
  const total = links[0]?.c ?? 0;
  if (total === 0) return { done: 0, total: 0 };

  const { unfinished } = await packageProgress(assigned.packageId, userId, dims);
  return { done: total - unfinished.length, total };
}

export type TaggingData = {
  package: PackageRow | null;
  fragment: (typeof fragments.$inferSelect) | null;
  position: number;
  total: number;
  answers: Record<string, string>;
  dimensions: DimensionRow[];
  /** Fragments whose visible dimensions are all answered. */
  doneCount: number;
  /** How many of the package's fragments are still unfinished. */
  incompleteCount: number;
  /** 1-based position of the first unfinished fragment, 0 when there is none. */
  firstIncomplete: number;
  /**
   * 1-based positions within this package where annotators still disagree.
   * Empty unless the package has been returned at least once; the supervisor
   * uses these to tell the annotator where to focus the re-review.
   */
  discrepantIndexes: number[];
  /**
   * What the rest of the team answered on this fragment, for the
   * dimensions where they disagree. Empty unless the package has come
   * back from the supervisor: in the first round the double annotation is
   * blind on purpose, and showing the others' answers would bias it.
   */
  comparison: DimensionComparison[];
  /**
   * True when this user must work only through the discrepant fragments:
   * the package came back from the supervisor and the user is an
   * annotator. Super admins keep the toggle — they open /etiquetar to
   * debug the flow, not to do the round.
   */
  forceDiscrepantOnly: boolean;
  /**
   * Stable, mentionable identity for the current fragment.
   * `displayId` is the canonical `<conversationId>#<fragmentIndex>` string
   * the annotator can copy-paste into chat; `null` when the fragment
   * has no `conversationId` (legacy uploads).
   */
  fragmentIdentity: {
    conversationId: string | null;
    fragmentIndex: number;
    fragmentTotal: number;
    displayId: string | null;
  };
};

/**
 * Pure helper that interprets what the user pasted/typed in the jump field
 * (or sent via `?fragment=`). Returns the lookup kind so callers can apply
 * it to the appropriate index. Numbers and empty strings return `null` —
 * the URL-only path uses `fragmentIndex` for those.
 */
export function parseFragmentLookup(raw: string | undefined | null):
  | { kind: 'convIdx'; conversationId: string; fragmentIndex: number }
  | { kind: 'conv'; conversationId: string }
  | { kind: 'id'; fragmentId: string }
  | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;
  // Number-only path is handled by the URL `fragmentIndex` parameter; we
  // don't need to treat it here.
  if (/^\d+$/.test(s)) return null;
  // Opaque fragment id (e.g. `t_mj3l2g_a8c1`).
  if (/^t_[a-z0-9_]+$/i.test(s)) return { kind: 'id', fragmentId: s };
  // `convId#fragIdx` — only split on the *last* `#` so conversation IDs
  // that themselves contain `#` (rare but possible) stay intact on the left.
  const hash = s.lastIndexOf('#');
  if (hash > 0 && hash < s.length - 1) {
    const left = s.slice(0, hash);
    const tail = s.slice(hash + 1);
    if (/^\d+$/.test(tail) && /^[A-Za-z0-9_\-.]+$/.test(left)) {
      return { kind: 'convIdx', conversationId: left, fragmentIndex: Number(tail) };
    }
  }
  // Bare conversationId — we'll jump to its first fragment in the package.
  if (/^[A-Za-z0-9_\-.]+$/.test(s)) return { kind: 'conv', conversationId: s };
  return null;
}

/**
 * The next fragment this user should annotate in a project, plus whatever
 * they already answered for it.
 */
export async function getTaggingData(
  projectId: string,
  userId: string,
  fragmentIndex?: number,
  fragmentLookup?: string,
): Promise<TaggingData> {
  const db = getDb();
  const dims = await getProjectDimensions(projectId);

  // Pick the package this user should work on next. Order by status priority
  // (in_progress > assigned > returned) so that:
  //  - a package the annotator already started stays on screen even after
  //    the first save flips it from `assigned` to `in_progress`,
  //  - sending a package automatically reveals the next actionable one,
  //  - `submitted` packages (waiting on the validator) fall off the queue.
  const assigned = await db.select({ a: packageAssignments, p: packages })
    .from(packageAssignments)
    .innerJoin(packages, eq(packages.id, packageAssignments.packageId))
    .where(and(
      eq(packageAssignments.userId, userId),
      eq(packages.projectId, projectId),
      inArray(packageAssignments.status, ['assigned', 'in_progress']),
    ))
    .orderBy(...orderByQueuePriority(packageAssignments.status, packages.code))
    .limit(1);

  const emptyIdentity = {
    conversationId: null, fragmentIndex: 0, fragmentTotal: 0, displayId: null,
  };
  const empty: TaggingData = {
    package: null, fragment: null, position: 0, total: 0,
    answers: {}, dimensions: dims, doneCount: 0,
    incompleteCount: 0, firstIncomplete: 0, discrepantIndexes: [], comparison: [],
    forceDiscrepantOnly: false,
    fragmentIdentity: emptyIdentity,
  };
  if (assigned.length === 0) return empty;

  return getTaggingDataForPackage(projectId, assigned[0]!.p.id, userId, {
    fragmentIndex, fragmentLookup,
  });
}

/**
 * The tagging screen for an explicit package and an explicit person.
 *
 * The annotator's own screen is "the package I should work on next"; the
 * admin preview is "this package, as this person sees it". Same
 * fragments, same answers, same forced discrepant-only rule — and the
 * rule is computed for the *previewed* person, because that is what the
 * admin is trying to see.
 */
export async function getTaggingDataForPackage(
  projectId: string,
  packageId: string,
  targetUserId: string,
  opts: { fragmentIndex?: number; fragmentLookup?: string } = {},
): Promise<TaggingData> {
  const { fragmentIndex, fragmentLookup } = opts;
  const db = getDb();
  const [dims, roleRows] = await Promise.all([
    getProjectDimensions(projectId),
    // The forced discrepant-only mode is an annotator rule. A super admin
    // opening /etiquetar is usually inspecting the flow, so they keep the
    // toggle. Read every role: a person can wear several hats in the same
    // project, and `annotator` is what matters here.
    db.select({ isSuperAdmin: users.isSuperAdmin, role: projectMembers.role })
      .from(users)
      .leftJoin(projectMembers, and(
        eq(projectMembers.userId, users.id),
        eq(projectMembers.projectId, projectId),
      ))
      .where(eq(users.id, targetUserId)),
  ]);
  const userRow = roleRows[0];
  const roles = roleRows
    .map((r) => r.role)
    .filter((r): r is DiscrepancyRole => !!r);

  const [allPackages, fragLinks] = await Promise.all([
    getPackages(projectId),
    db.select({ f: fragments, order: packageFragments.order })
      .from(packageFragments)
      .innerJoin(fragments, eq(fragments.id, packageFragments.fragmentId))
      .where(eq(packageFragments.packageId, packageId))
      .orderBy(asc(packageFragments.order)),
  ]);
  // `pkg` is resolved through the project's own package list, so a
  // package from another project resolves to null and yields no data.
  const pkg = allPackages.find((p) => p.id === packageId) ?? null;

  const emptyIdentity = {
    conversationId: null, fragmentIndex: 0, fragmentTotal: 0, displayId: null,
  };
  const empty: TaggingData = {
    package: pkg, fragment: null, position: 0, total: 0,
    answers: {}, dimensions: dims, doneCount: 0,
    incompleteCount: 0, firstIncomplete: 0, discrepantIndexes: [], comparison: [],
    forceDiscrepantOnly: false,
    fragmentIdentity: emptyIdentity,
  };

  // For returned packages, surface the fragments where annotators still
  // disagree so the annotator knows what to re-review. We only compute
  // this when there's been at least one return: before that, the package
  // is mid-progress and this view has no business pointing at fragments
  // the supervisor hasn't acted on yet.
  const wasReturned = !!pkg && (pkg.returnCount > 0 || pkg.status === 'returned');
  // An annotator working on a returned package walks the discrepant
  // fragments and nothing else. A returned package with no team cannot
  // be compared, so there is no list to force anyone into.
  const forceDiscrepantOnly = mustWorkOnlyDiscrepant({
    isSuperAdmin: !!userRow?.isSuperAdmin,
    roles,
    returnCount: pkg?.returnCount ?? 0,
    status: pkg?.status ?? null,
    hasTeam: !!pkg?.teamId,
  });

  let discrepantIndexes: number[] = [];
  if (pkg && pkg.teamId && wasReturned) {
    const idToIndex = new Map(fragLinks.map((l, i) => [l.f.id, i + 1]));
    const fragIdsInPkg = new Set(idToIndex.keys());
    const allDiscrepant = await getTeamDiscrepantFragments(pkg.teamId);
    discrepantIndexes = allDiscrepant
      .filter((d) => fragIdsInPkg.has(d.fragmentId))
      .map((d) => idToIndex.get(d.fragmentId)!)
      .filter((n): n is number => Number.isFinite(n))
      .sort((a, b) => a - b);
  }

  if (fragLinks.length === 0) {
    return { ...empty, discrepantIndexes, forceDiscrepantOnly };
  }

  // Progress is measured in finished fragments, not merely touched ones:
  // saving writes a row per dimension, so "has annotations" says nothing
  // about whether the annotator actually answered.
  const { unfinished } = await packageProgress(packageId, targetUserId, dims);

  // Default to the first unfinished fragment; honour an explicit index.
  let idx = fragmentIndex;
  if (idx === undefined || idx < 0 || idx >= fragLinks.length) {
    // A forced annotator lands on the first discrepant fragment: the
    // package came back precisely so those get fixed, and everything was
    // already completed in round 1 (so `unfinished` is empty and the
    // plain fallback would drop them on fragment #1).
    if (forceDiscrepantOnly && discrepantIndexes.length > 0) {
      idx = discrepantIndexes[0]! - 1;
    } else {
      idx = unfinished[0] ?? 0;
    }
  }

  // Resolve an ID-style lookup against the package's fragments. This must
  // happen AFTER `idx` is bounded but BEFORE we read fragLinks[idx], so
  // both URL and `?fragment=` paths reach the same `link` line below.
  const lookup = parseFragmentLookup(fragmentLookup);
  if (lookup) {
    let resolved: number | undefined;
    if (lookup.kind === 'id') {
      resolved = fragLinks.findIndex((l) => l.f.id === lookup.fragmentId);
    } else if (lookup.kind === 'convIdx') {
      resolved = fragLinks.findIndex(
        (l) => l.f.conversationId === lookup.conversationId
            && l.f.fragmentIndex === lookup.fragmentIndex,
      );
    } else {
      resolved = fragLinks.findIndex((l) => l.f.conversationId === lookup.conversationId);
    }
    if (resolved >= 0) idx = resolved;
    // Not found → keep the position chosen above (fallback to first
    // unfinished, which is what the user expects when they typo an ID).
  }

  const link = fragLinks[idx];
  if (!link) {
    return { ...empty, discrepantIndexes, forceDiscrepantOnly };
  }
  const fragment = link.f;
  const existing = await db.select()
    .from(annotations)
    .where(and(eq(annotations.fragmentId, fragment.id), eq(annotations.userId, targetUserId)));

  const answers: Record<string, string> = {};
  for (const a of existing) {
    if (!a.skipped && a.value !== null) answers[a.dimensionId] = a.value;
  }

  const fragmentIdentity = {
    conversationId: fragment.conversationId ?? null,
    fragmentIndex: fragment.fragmentIndex,
    fragmentTotal: fragment.fragmentTotal,
    displayId: fragment.conversationId
      ? `${fragment.conversationId}#${fragment.fragmentIndex}`
      : null,
  };

  // The comparison with the team only exists once the package has come
  // back: that is the round where the disagreements have to be settled.
  // In the first round the labels are blind to each other on purpose.
  const comparison = wasReturned && pkg?.teamId
    ? await getFragmentTeamComparison({
      packageId: pkg.id, fragmentId: fragment.id, userId: targetUserId,
    })
    : [];

  return {
    package: pkg, fragment, position: idx + 1, total: fragLinks.length,
    answers, dimensions: dims,
    doneCount: fragLinks.length - unfinished.length,
    incompleteCount: unfinished.length,
    firstIncomplete: unfinished.length > 0 ? unfinished[0]! + 1 : 0,
    discrepantIndexes,
    forceDiscrepantOnly,
    fragmentIdentity,
    comparison,
  };
}

/**
 * What the rest of the team answered on one fragment, dimension by
 * dimension — only where they disagree.
 *
 * The comparison is against the *team* of the package: the people who
 * labelled the same fragments. The person's own answers are the ones the
 * screen already shows, so they are passed apart to keep the comparison
 * honest (never the viewer's own labels counting as a second opinion).
 */
export async function getFragmentTeamComparison(input: {
  packageId: string;
  fragmentId: string;
  /** Whose screen this is; they are left out of the comparison. */
  userId: string;
}): Promise<DimensionComparison[]> {
  const db = getDb();
  const pkgRows = await db.select({ teamId: packages.teamId })
    .from(packages).where(eq(packages.id, input.packageId)).limit(1);
  const teamId = pkgRows[0]?.teamId;
  if (!teamId) return [];

  const memberRows = await db.select({
    userId: teamMembers.userId, name: users.name, color: users.avatarColor,
  }).from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(eq(teamMembers.teamId, teamId));

  const teammates = memberRows.filter((m) => m.userId !== input.userId);
  if (teammates.length === 0) return [];

  const [peerRows, myRows] = await Promise.all([
    db.select({
      a: annotations, u: users,
    }).from(annotations)
      .innerJoin(users, eq(users.id, annotations.userId))
      .where(and(
        eq(annotations.fragmentId, input.fragmentId),
        inArray(annotations.userId, teammates.map((t) => t.userId)),
      )),
    db.select().from(annotations).where(and(
      eq(annotations.fragmentId, input.fragmentId),
      eq(annotations.userId, input.userId),
    )),
  ]);

  const toRow = (r: typeof peerRows[number]): ComparisonRow => ({
    userId: r.a.userId,
    name: r.u.name ?? r.u.email,
    color: r.u.avatarColor,
    dimensionId: r.a.dimensionId,
    value: r.a.value,
    skipped: r.a.skipped,
  });

  return buildTeamComparison({
    peers: peerRows.map(toRow),
    mine: myRows.map((r) => ({
      userId: r.userId,
      name: '',
      color: null,
      dimensionId: r.dimensionId,
      value: r.value,
      skipped: r.skipped,
    })),
  });
}

/**
 * A person an admin can watch: everybody with an assignment in a package
 * of this project, with the packages they were given.
 */
export type PreviewTarget = {
  userId: string;
  name: string;
  email: string;
  color: string | null;
  packages: Array<{
    id: string;
    code: string;
    /** Status of the package itself (assigned, in_progress, submitted…). */
    packageStatus: string;
    /** Status of this person's assignment within the package. */
    assignmentStatus: string;
    isLead: boolean;
  }>;
};

/**
 * Who can be previewed, and in which packages.
 *
 * The list comes from the assignments rather than from the membership
 * table: what matters is who was actually given work to label.
 */
export async function getPreviewTargets(projectId: string): Promise<PreviewTarget[]> {
  const db = getDb();
  const rows = await db.select({ a: packageAssignments, p: packages, u: users })
    .from(packageAssignments)
    .innerJoin(packages, eq(packages.id, packageAssignments.packageId))
    .innerJoin(users, eq(users.id, packageAssignments.userId))
    .where(eq(packages.projectId, projectId))
    .orderBy(asc(users.name), asc(packages.code));

  const byUser = new Map<string, PreviewTarget>();
  for (const { a, p, u } of rows) {
    const target = byUser.get(u.id) ?? {
      userId: u.id, name: u.name ?? u.email, email: u.email,
      color: u.avatarColor, packages: [],
    };
    target.packages.push({
      id: p.id, code: p.code, packageStatus: p.status,
      assignmentStatus: a.status, isLead: a.isLead,
    });
    byUser.set(u.id, target);
  }
  return [...byUser.values()];
}

// ─── Mirror discrepancies (package level, annotator vs annotator) ────

export type MirrorComparison = {
  packageCode: string;
  annotators: string[];
  comparedFragments: number;
  discrepantFragments: number;
  pct: number;
  /** Project-wide discrepancy threshold (fraction, e.g. 0.12 = 12%). */
  threshold: number;
  byDimension: Array<{ name: string; pct: number; disagreed: number; comparable: number }>;
  rows: Array<{
    index: number; fragmentId: string; text: string;
    dimension: string;
    values: Record<string, string>;
    agreed: boolean;
    /** Mentionable ID for the row: `<conversationId>#<fragmentIndex>`
     *  or `null` when the fragment has no conversationId. */
    displayId: string | null;
    conversationId: string | null;
    fragmentIndex: number;
  }>;
};

export async function getMirrorComparison(projectId: string, packageId?: string): Promise<MirrorComparison | null> {
  const db = getDb();
  const [pkgs, threshold] = await Promise.all([
    getPackages(projectId),
    getProjectThreshold(projectId),
  ]);
  const pkg = packageId ? pkgs.find((p) => p.id === packageId) : pkgs[0];
  if (!pkg) return null;

  const [rows, dimRows, freeText] = await Promise.all([
    db.select({ a: annotations, f: fragments, u: users })
      .from(annotations)
      .innerJoin(fragments, eq(fragments.id, annotations.fragmentId))
      .innerJoin(users, eq(users.id, annotations.userId))
      .where(eq(annotations.packageId, pkg.id)),
    db.select({ id: dimensions.id, name: dimensions.name }).from(dimensions),
    freeTextDimensionIds(),
  ]);
  const dimName = new Map(dimRows.map((d) => [d.id, d.name]));

  const ratings: RatingRow[] = rows
    .filter((r) => !freeText.has(r.a.dimensionId))
    .map((r) => ({
      fragmentId: r.a.fragmentId, dimensionId: r.a.dimensionId, userId: r.a.userId,
      value: r.a.value, skipped: r.a.skipped,
    }));
  const report = computeDiscrepancies(ratings);

  // Fragment-by-fragment rows, only where annotators diverged.
  type Cell = {
    text: string; values: Record<string, string>;
    conversationId: string | null; fragmentIndex: number;
  };
  const cells = new Map<string, Cell>();
  const order: string[] = [];
  for (const { a, f, u } of rows) {
    if (freeText.has(a.dimensionId)) continue;
    const key = `${f.id}::${a.dimensionId}`;
    if (!cells.has(key)) {
      cells.set(key, {
        text: f.text, values: {},
        conversationId: f.conversationId ?? null,
        fragmentIndex: f.fragmentIndex,
      });
      order.push(key);
    }
    cells.get(key)!.values[u.name ?? u.email] = a.skipped || a.value === null ? '—' : a.value;
  }

  const outRows: MirrorComparison['rows'] = [];
  let i = 0;
  for (const key of order) {
    const [fragmentId = '', dimensionId = ''] = key.split('::');
    const cell = cells.get(key)!;
    const values = Object.values(cell.values);
    if (values.length < 2) continue;
    const agreed = new Set(values).size === 1;
    if (agreed) continue;
    i++;
    outRows.push({
      index: i, fragmentId, text: cell.text,
      dimension: dimName.get(dimensionId) ?? '—',
      values: cell.values, agreed,
      displayId: cell.conversationId
        ? `${cell.conversationId}#${cell.fragmentIndex}`
        : null,
      conversationId: cell.conversationId,
      fragmentIndex: cell.fragmentIndex,
    });
  }

  return {
    packageCode: pkg.code,
    annotators: pkg.assignments.map((a) => a.name),
    comparedFragments: report.comparableFragments,
    discrepantFragments: report.discrepantFragments,
    pct: report.ratingPct,
    threshold,
    byDimension: report.byDimension.map((d) => ({
      name: dimName.get(d.dimensionId) ?? '—', pct: d.pct,
      disagreed: d.disagreed, comparable: d.comparable,
    })),
    rows: outRows.slice(0, 60),
  };
}

// ─── Raw labelled export ─────────────────────────────────────────────

/**
 * Every label assigned to a package, surfaced verbatim — without the 60-row
 * cap or the discrepant-only filter that the on-screen table applies. The
 * XLSX endpoint at `app/api/discrepancias/crudo/route.ts` is the only
 * caller today. Free-text dimensions are excluded (same as
 * `getMirrorComparison`): they have no comparable value for the
 * side-by-side cell layout.
 */
export type PackageRawLabels = {
  packageCode: string;
  packageStatus: string;
  /** Order matters: the sheet lays these out as columns, lead first. */
  annotators: Array<{ userId: string; name: string; isLead: boolean }>;
  rows: Array<{
    fragmentIndex: number;
    fragmentId: string;
    displayId: string | null;
    question: string | null;
    text: string;
    dimensionId: string;
    dimension: string;
    /** annotator name → label string, with `—` for skipped / null. */
    values: Record<string, string>;
    /** Most common non-skipped value across annotators, or null when no
     *  values contribute or there's a perfect tie. */
    consensus: string | null;
    agreed: boolean;
  }>;
};

export async function getPackageRawLabels(
  packageId: string,
): Promise<PackageRawLabels | null> {
  if (!packageId) return null;
  const db = getDb();

  const [pkgRows, freeText] = await Promise.all([
    db.select({ p: packages, t: teams })
      .from(packages)
      .leftJoin(teams, eq(teams.id, packages.teamId))
      .where(eq(packages.id, packageId))
      .limit(1),
    freeTextDimensionIds(),
  ]);
  const pkg = pkgRows[0];
  if (!pkg) return null;

  const [annotatorRows, annotRows, dimRows, fragRows] = await Promise.all([
    db.select({ a: packageAssignments, u: users })
      .from(packageAssignments)
      .innerJoin(users, eq(users.id, packageAssignments.userId))
      .where(eq(packageAssignments.packageId, packageId))
      // match getPackages ordering: lead first, then creation order
      .orderBy(desc(packageAssignments.isLead)),
    db.select({ a: annotations, f: fragments, u: users })
      .from(annotations)
      .innerJoin(fragments, eq(fragments.id, annotations.fragmentId))
      .innerJoin(users, eq(users.id, annotations.userId))
      .where(eq(annotations.packageId, packageId)),
    db.select({ id: dimensions.id, name: dimensions.name }).from(dimensions),
    // Map fragmentId → meta so we can show question + displayId even for
    // fragments where the annotation join above leaves gaps.
    db.select({
      id: fragments.id, text: fragments.text, question: fragments.question,
      fragmentIndex: fragments.fragmentIndex, conversationId: fragments.conversationId,
    })
      .from(fragments)
      .innerJoin(packageFragments, eq(packageFragments.fragmentId, fragments.id))
      .where(eq(packageFragments.packageId, packageId)),
  ]);

  const dimName = new Map(dimRows.map((d) => [d.id, d.name]));
  const fragMeta = new Map(fragRows.map((f) => [f.id, f]));

  const annotators = annotatorRows.map((r) => ({
    userId: r.u.id,
    name: r.u.name ?? r.u.email,
    isLead: r.a.isLead,
  }));

  // Build (fragmentId × dimensionId) → cell, mirroring the layout used
  // by getMirrorComparison but WITHOUT filtering agreed rows. The shape
  // intentionally matches so a future collapse is one deletion away.
  type Cell = {
    values: Record<string, string>;
    seenAnnotators: Set<string>;
    consensus: string | null;
    agreed: boolean;
  };
  const cells = new Map<string, Cell>();
  const order: string[] = [];
  for (const { a, f, u } of annotRows) {
    if (freeText.has(a.dimensionId)) continue;
    const key = `${f.id}::${a.dimensionId}`;
    if (!cells.has(key)) {
      cells.set(key, { values: {}, seenAnnotators: new Set(), consensus: null, agreed: false });
      order.push(key);
    }
    const cell = cells.get(key)!;
    const who = u.name ?? u.email;
    const rawValue: string | null = a.skipped || a.value === null ? '—' : a.value;
    cell.values[who] = rawValue;
    cell.seenAnnotators.add(who);
  }

  // Compute consensus & agreed per cell in a second pass so we have the
  // full annotator set before deciding the majority. `—` is excluded
  // from the vote; if everyone skipped, consensus is null.
  const rows: PackageRawLabels['rows'] = [];
  let orderedIdx = 0;
  for (const key of order) {
    const [fragmentId = '', dimensionId = ''] = key.split('::');
    const cell = cells.get(key)!;
    const counts = new Map<string, number>();
    let total = 0;
    for (const v of Object.values(cell.values)) {
      if (v === '—') continue;
      counts.set(v, (counts.get(v) ?? 0) + 1);
      total += 1;
    }
    let consensus: string | null = null;
    let agreed = false;
    // Consensus and agreement both require ≥2 distinct voters — same
    // gate as `agreed`. A single annotator alone has nothing to compare
    // against, so a one-vote majority isn't a "consensus" worth
    // surfacing in the export column. (Mirrors Excel's `Estado` helper
    // which also keys off Votos ≥ 2.)
    if (total >= 2) {
      let bestCount = 0;
      let bestValue: string | null = null;
      let tied = false;
      for (const [v, c] of counts) {
        if (c > bestCount) { bestCount = c; bestValue = v; tied = false; }
        else if (c === bestCount) { tied = true; }
      }
      // A perfect tie (every value distinct with same count) yields null;
      // every other case picks the plurality among the ≥2 voters.
      if (!(tied && counts.size > 1)) consensus = bestValue;
      // "Agreed" needs all voters picking the same value.
      agreed = counts.size === 1;
    }
    const meta = fragMeta.get(fragmentId);
    if (!meta) continue;
    orderedIdx++;
    rows.push({
      fragmentIndex: orderedIdx,
      fragmentId,
      displayId: meta.conversationId
        ? `${meta.conversationId}#${meta.fragmentIndex}`
        : null,
      question: meta.question,
      text: meta.text,
      dimensionId,
      dimension: dimName.get(dimensionId) ?? '—',
      values: cell.values,
      consensus,
      agreed,
    });
  }

  return {
    packageCode: pkg.p.code,
    packageStatus: pkg.p.status,
    annotators,
    rows,
  };
}

// ─── Qualitative validation ──────────────────────────────────────────

export type QualTeamRow = {
  teamId: string; teamName: string; members: string[];
  packageCode: string | null;
  total: number; reviewed: number; pending: number; corrected: number;
  status: 'pending' | 'progress' | 'done';
  lastReview: Date | null;
};

/**
 * The dimensions a fragment carries a consensus label for — that is, the
 * ones the validator is shown in the review panel.
 *
 * Shared by the review panel and the breakdown so both agree on what
 * "the labels the validator saw" means: a dimension that every annotator
 * skipped is not shown, and free-text dimensions are not judged.
 */
function consensusDimensionsByFragment(
  rows: Array<{ fragmentId: string; dimensionId: string; value: string | null; skipped: boolean }>,
  freeText: Set<string>,
): Map<string, Set<string>> {
  const byFragment = new Map<string, Set<string>>();
  for (const a of rows) {
    if (a.skipped || a.value === null) continue;
    if (freeText.has(a.dimensionId)) continue;
    let dims = byFragment.get(a.fragmentId);
    if (!dims) { dims = new Set(); byFragment.set(a.fragmentId, dims); }
    dims.add(a.dimensionId);
  }
  return byFragment;
}


export async function getQualValidationTeams(projectId: string): Promise<QualTeamRow[]> {
  const db = getDb();
  const [teamRows, rows] = await Promise.all([
    getTeams(projectId),
    db.select({ v: qualValidations, p: packages })
      .from(qualValidations)
      .leftJoin(packages, eq(packages.id, qualValidations.packageId))
      .where(eq(qualValidations.projectId, projectId)),
  ]);

  return teamRows.map((team) => {
    const mine = rows.filter((r) => r.v.teamId === team.id);
    const reviewed = mine.filter((r) => r.v.status !== 'pending').length;
    const corrected = mine.filter((r) => r.v.status === 'corrected').length;
    const dates = mine.map((r) => r.v.reviewedAt).filter(Boolean) as Date[];
    const status: QualTeamRow['status'] = reviewed === 0 ? 'pending'
      : reviewed === mine.length ? 'done' : 'progress';
    return {
      teamId: team.id, teamName: team.name, members: team.members.map((m) => m.name),
      packageCode: mine[0]?.p?.code ?? null,
      total: mine.length, reviewed, pending: mine.length - reviewed, corrected,
      status,
      lastReview: dates.length ? new Date(Math.max(...dates.map((d) => d.getTime()))) : null,
    };
  });
}

export type QualSampleFragment = {
  validationId: string; fragmentId: string;
  question: string | null; answer: string;
  status: string; rejectReason: string | null;
  labels: Array<{ dimensionId: string; name: string; value: string; options: string[] }>;
  corrections: Record<string, string>;
};

export async function getQualSample(teamId: string): Promise<QualSampleFragment[]> {
  const db = getDb();
  const validations = await db.select({ v: qualValidations, f: fragments })
    .from(qualValidations)
    .innerJoin(fragments, eq(fragments.id, qualValidations.fragmentId))
    .where(eq(qualValidations.teamId, teamId))
    .orderBy(asc(qualValidations.createdAt));
  if (validations.length === 0) return [];

  const fragmentIds = validations.map((v) => v.f.id);
  const [rows, dimRows, valueRows, corrections] = await Promise.all([
    db.select({ a: annotations }).from(annotations).where(inArray(annotations.fragmentId, fragmentIds)),
    db.select({ id: dimensions.id, name: dimensions.name, kind: dimensions.kind }).from(dimensions),
    db.select().from(dimensionValues).orderBy(asc(dimensionValues.order)),
    db.select().from(qualCorrections).where(inArray(qualCorrections.validationId, validations.map((v) => v.v.id))),
  ]);

  const dimInfo = new Map(dimRows.map((d) => [d.id, d]));
  const optionsBy = new Map<string, string[]>();
  for (const v of valueRows) {
    const bucket = optionsBy.get(v.dimensionId) ?? [];
    bucket.push(v.label);
    optionsBy.set(v.dimensionId, bucket);
  }
  const correctionsBy = new Map<string, Record<string, string>>();
  for (const c of corrections) {
    const rec = correctionsBy.get(c.validationId) ?? {};
    rec[c.dimensionId] = c.correctedValue ?? '';
    correctionsBy.set(c.validationId, rec);
  }

  // Majority answer per (fragment, dimension) — what the validator reviews.
  const byFragment = new Map<string, Map<string, string[]>>();
  for (const { a } of rows) {
    if (a.skipped || a.value === null) continue;
    let dims = byFragment.get(a.fragmentId);
    if (!dims) { dims = new Map(); byFragment.set(a.fragmentId, dims); }
    const bucket = dims.get(a.dimensionId) ?? [];
    bucket.push(a.value);
    dims.set(a.dimensionId, bucket);
  }

  return validations.map(({ v, f }) => {
    const dims = byFragment.get(f.id) ?? new Map();
    const labels: QualSampleFragment['labels'] = [];
    for (const [dimensionId, values] of dims) {
      const info = dimInfo.get(dimensionId);
      if (!info || info.kind === 'free-text') continue;
      const counts = new Map<string, number>();
      for (const val of values) counts.set(val, (counts.get(val) ?? 0) + 1);
      let best: string = values[0] ?? ''; let bestCount = 0;
      for (const [val, c] of counts) if (c > bestCount) { best = val; bestCount = c; }
      labels.push({ dimensionId, name: info.name, value: best, options: optionsBy.get(dimensionId) ?? [] });
    }
    return {
      validationId: v.id, fragmentId: f.id,
      question: f.question, answer: f.text,
      status: v.status, rejectReason: v.rejectReason,
      labels: labels.sort((a, b) => a.name.localeCompare(b.name)),
      corrections: correctionsBy.get(v.id) ?? {},
    };
  });
}

// ─── Qualitative breakdown (desglose) ────────────────────────────────

/** The sign-off of a team's qualitative validation, with its frozen figures. */
export type QualClosureInfo = {
  closedAt: Date;
  closedByName: string | null;
  /** % of reviewed labels the validator changed, as frozen at closing. */
  labelRate: number | null;
  /** % of reviewed fragments with a correction, as frozen at closing. */
  fragmentRate: number | null;
  sampleSize: number;
  reviewed: number;
  correctedFragments: number;
  reviewedLabels: number;
  correctedLabels: number;
};

export type QualBreakdownRow = {
  teamId: string; teamName: string; packageCode: string | null;
  breakdown: QualBreakdown;
  /** The current sign-off of this team's validation, if it has one. */
  closure: QualClosureInfo | null;
};

export type QualBreakdownData = {
  teams: QualBreakdownRow[];
  /** Every team together: the final figure of the process. */
  overall: QualBreakdown;
  /** The most corrected dimensions of the whole project. */
  byDimension: Array<{ dimensionId: string; name: string; corrected: number; comparable: number; pct: number }>;
  /** Teams whose validation is already signed off. */
  closedTeams: number;
};

/**
 * What the qualitative validation found, per team and for the project.
 *
 * The numbers are recomputed from the annotations on every request, the
 * same way the quantitative validation recomputes its own: the sample
 * grows as the validator works, and a stored aggregate would drift.
 * What is *not* recomputed is the sign-off: `qual_closures` freezes the
 * figures of the moment the validation was closed.
 */
export async function getQualBreakdown(projectId: string): Promise<QualBreakdownData> {
  const db = getDb();
  const [teamRows, validationRows, dimRows, freeText] = await Promise.all([
    getTeams(projectId),
    db.select({ v: qualValidations, p: packages })
      .from(qualValidations)
      .leftJoin(packages, eq(packages.id, qualValidations.packageId))
      .where(eq(qualValidations.projectId, projectId)),
    db.select({ id: dimensions.id, name: dimensions.name }).from(dimensions),
    freeTextDimensionIds(),
  ]);

  const empty = computeQualBreakdown([]);
  const dimName = new Map(dimRows.map((d) => [d.id, d.name]));
  if (validationRows.length === 0) {
    return {
      teams: teamRows.map((t) => ({
        teamId: t.id, teamName: t.name, packageCode: null, breakdown: empty, closure: null,
      })),
      overall: empty, byDimension: [], closedTeams: 0,
    };
  }

  const fragmentIds = [...new Set(validationRows.map((r) => r.v.fragmentId))];
  const validationIds = validationRows.map((r) => r.v.id);
  const [annotationRows, correctionRows, closureRows, userRows] = await Promise.all([
    db.select({
      fragmentId: annotations.fragmentId, dimensionId: annotations.dimensionId,
      value: annotations.value, skipped: annotations.skipped,
    }).from(annotations).where(inArray(annotations.fragmentId, fragmentIds)),
    db.select({ validationId: qualCorrections.validationId, dimensionId: qualCorrections.dimensionId })
      .from(qualCorrections).where(inArray(qualCorrections.validationId, validationIds)),
    db.select({ c: qualClosures }).from(qualClosures)
      .where(eq(qualClosures.projectId, projectId)).orderBy(desc(qualClosures.closedAt)),
    db.select({ id: users.id, name: users.name, email: users.email }).from(users),
  ]);

  const userName = new Map(userRows.map((u) => [u.id, u.name ?? u.email]));

  // Latest closure per team: a re-opened validation is certified again.
  const closureByTeam = new Map<string, QualClosureInfo>();
  for (const { c } of closureRows) {
    if (closureByTeam.has(c.teamId)) continue;
    closureByTeam.set(c.teamId, {
      closedAt: c.closedAt,
      closedByName: c.closedBy ? (userName.get(c.closedBy) ?? null) : null,
      labelRate: c.labelRate, fragmentRate: c.fragmentRate,
      sampleSize: c.sampleSize, reviewed: c.reviewed,
      correctedFragments: c.correctedFragments,
      reviewedLabels: c.reviewedLabels, correctedLabels: c.correctedLabels,
    });
  }

  const shownByFragment = consensusDimensionsByFragment(annotationRows, freeText);
  const correctedByValidation = new Map<string, string[]>();
  for (const c of correctionRows) {
    const list = correctedByValidation.get(c.validationId) ?? [];
    list.push(c.dimensionId);
    correctedByValidation.set(c.validationId, list);
  }

  const reviewsByTeam = new Map<string, QualReview[]>();
  const allReviews: QualReview[] = [];
  for (const { v } of validationRows) {
    const review: QualReview = {
      reviewed: v.status !== 'pending',
      dimensionIds: [...(shownByFragment.get(v.fragmentId) ?? [])],
      correctedDimensionIds: correctedByValidation.get(v.id) ?? [],
    };
    allReviews.push(review);
    const list = reviewsByTeam.get(v.teamId) ?? [];
    list.push(review);
    reviewsByTeam.set(v.teamId, list);
  }

  const packageCodeByTeam = new Map<string, string>();
  for (const { v, p } of validationRows) {
    if (p && !packageCodeByTeam.has(v.teamId)) packageCodeByTeam.set(v.teamId, p.code);
  }

  const teams: QualBreakdownRow[] = teamRows.map((t) => ({
    teamId: t.id, teamName: t.name,
    packageCode: packageCodeByTeam.get(t.id) ?? null,
    breakdown: computeQualBreakdown(reviewsByTeam.get(t.id) ?? []),
    closure: closureByTeam.get(t.id) ?? null,
  }));

  const overall = computeQualBreakdown(allReviews);

  return {
    teams,
    overall,
    byDimension: overall.byDimension.map((d) => ({
      ...d,
      name: dimName.get(d.dimensionId) ?? '—',
    })),
    closedTeams: teams.filter((t) => t.closure !== null).length,
  };
}

// ─── Kappa view ──────────────────────────────────────────────────────
export type KappaData = {
  overall: number | null;
  byDimension: Array<{ name: string; kappa: number | null; comparable: number }>;
  comparableFragments: number;
  threshold: number;
};

export const KAPPA_THRESHOLD = 0.85;

export async function getKappaData(projectId: string): Promise<KappaData> {
  const db = getDb();
  const pkgs = await getPackages(projectId);
  const [ratings, dimRows, freeText] = await Promise.all([
    ratingsForPackages(pkgs.map((p) => p.id)),
    db.select({ id: dimensions.id, name: dimensions.name }).from(dimensions),
    freeTextDimensionIds(),
  ]);
  const dimName = new Map(dimRows.map((d) => [d.id, d.name]));
  const report = computeDiscrepancies(ratings, freeText);

  return {
    overall: report.overallKappa,
    comparableFragments: report.comparableFragments,
    threshold: KAPPA_THRESHOLD,
    byDimension: report.byDimension
      .map((d) => ({ name: dimName.get(d.dimensionId) ?? '—', kappa: d.kappa, comparable: d.comparable }))
      .sort((a, b) => (b.kappa ?? -1) - (a.kappa ?? -1)),
  };
}

// ─── Upload & segmentation ───────────────────────────────────────────

export type UploadRow = typeof corpusUploads.$inferSelect & {
  /** Packages that already hold fragments of this upload. */
  assignedPackages: string[];
  /** Annotations already recorded on its fragments. */
  annotations: number;
  /** True while nothing of this upload has been handed out yet. */
  deletable: boolean;
};

/**
 * The corpus loads of a project, newest first, each with the state that
 * decides whether it can still be deleted.
 *
 * A load is deletable while none of its fragments sits in a package that
 * has been assigned — that is the guard behind the "Eliminar" button, so
 * the list can say *why* a load is locked instead of just greying out.
 */
export async function getUploads(projectId: string): Promise<UploadRow[]> {
  const db = getDb();
  const uploads = await db.select().from(corpusUploads)
    .where(eq(corpusUploads.projectId, projectId))
    .orderBy(desc(corpusUploads.createdAt));
  if (uploads.length === 0) return [];

  const held = await db.select({
    uploadId: fragments.uploadId,
    packageId: packages.id,
    code: packages.code,
    status: packages.status,
  })
    .from(packageFragments)
    .innerJoin(fragments, eq(fragments.id, packageFragments.fragmentId))
    .innerJoin(packages, eq(packages.id, packageFragments.packageId))
    .where(eq(fragments.projectId, projectId))
    .groupBy(fragments.uploadId, packages.id, packages.code, packages.status);

  // Assignments counted per package on their own query: joining them in
  // would multiply them by the number of fragments the package holds.
  const assignments = held.length
    ? await db.select({ packageId: packageAssignments.packageId, c: count() })
        .from(packageAssignments)
        .where(inArray(packageAssignments.packageId, held.map((h) => h.packageId)))
        .groupBy(packageAssignments.packageId)
    : [];
  const assignedBy = new Map<string, number>(
    assignments.map((a): [string, number] => [a.packageId, a.c]),
  );

  // Anotaciones ya registradas sobre los fragmentos de cada carga: un
  // paquete desasignado conserva las suyas, así que también bloquean.
  const annotated = await db.select({ uploadId: fragments.uploadId, c: count() })
    .from(annotations)
    .innerJoin(fragments, eq(fragments.id, annotations.fragmentId))
    .where(eq(fragments.projectId, projectId))
    .groupBy(fragments.uploadId);
  const annotationsByUpload = new Map<string, number>(
    annotated.map((a): [string, number] => [a.uploadId ?? '', a.c]),
  );

  const byUpload = new Map<string, typeof held>();
  for (const h of held) {
    if (!h.uploadId) continue;
    const list = byUpload.get(h.uploadId);
    if (list) list.push(h);
    else byUpload.set(h.uploadId, [h]);
  }

  return uploads.map((u) => {
    const list = byUpload.get(u.id) ?? [];
    const heldPackages = list.map((h) => ({
      code: h.code,
      status: h.status,
      assignments: assignedBy.get(h.packageId) ?? 0,
    }));
    const locked = lockedUploadPackages(heldPackages);
    const annotationCount = annotationsByUpload.get(u.id) ?? 0;
    return {
      ...u,
      assignedPackages: locked.map((h) => h.code),
      annotations: annotationCount,
      deletable: isUploadDeletable({ packages: heldPackages, annotations: annotationCount }),
    };
  });
}

export async function getSegmentationConfigs(projectId: string) {
  const db = getDb();
  return db.select().from(segmentationConfigs)
    .where(eq(segmentationConfigs.projectId, projectId))
    .orderBy(asc(segmentationConfigs.name));
}

export async function getFragmentSample(projectId: string, limit = 1) {
  const db = getDb();
  return db.select().from(fragments)
    .where(eq(fragments.projectId, projectId))
    .orderBy(asc(fragments.id))
    .limit(limit);
}

// ─── Report ──────────────────────────────────────────────────────────

export type ReportData = {
  packagesReviewed: number;
  fragmentsCompared: number;
  inconsistencyRate: number;
  threshold: number;
  overThreshold: number;
  worstDimension: { name: string; pct: number } | null;
  byDimension: Array<{ name: string; pct: number }>;
  returnedPackages: Array<{ code: string; returns: number; version: number; status: string; notes: string | null }>;
};

export async function getReportData(projectId: string): Promise<ReportData> {
  const db = getDb();
  const [pkgs, teamValidations, dimRows, freeText, threshold] = await Promise.all([
    getPackages(projectId),
    getTeamValidations(projectId),
    db.select({ id: dimensions.id, name: dimensions.name }).from(dimensions),
    freeTextDimensionIds(),
    getProjectThreshold(projectId),
  ]);
  const dimName = new Map(dimRows.map((d) => [d.id, d.name]));
  const ratings = await ratingsForPackages(pkgs.map((p) => p.id));
  const report = computeDiscrepancies(ratings, freeText);

  const byDimension = report.byDimension.map((d) => ({ name: dimName.get(d.dimensionId) ?? '—', pct: d.pct }));

  return {
    packagesReviewed: pkgs.length,
    fragmentsCompared: report.comparableFragments,
    inconsistencyRate: report.ratingPct,
    threshold,
    overThreshold: teamValidations.filter((t) => (t.errorRate ?? 0) >= threshold).length,
    worstDimension: byDimension[0] ?? null,
    byDimension: byDimension.slice(0, 8),
    returnedPackages: pkgs
      .filter((p) => p.returnCount > 0 || p.status === 'returned' || p.status === 'blocked')
      .map((p) => ({ code: p.code, returns: p.returnCount, version: p.version, status: p.status, notes: p.notes })),
  };
}

/** Lightweight user summary for the new-member typeahead. */
export type CandidateRow = {
  id: string;
  name: string;
  email: string;
  color: string | null;
  /** Other projects the candidate is already in. Empty if they're a brand-new user.
   *  `roles` aggregates every role they carry in that project, so a person
   *  who is both annotator and validador_cualitativo in the same project
   *  shows up as one entry with two roles, not two entries. */
  projects: { id: string; name: string; roles: string[] }[];
};
