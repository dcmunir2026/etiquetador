/**
 * What the qualitative validation found, in numbers.
 *
 * The quantitative side measures disagreement *between* annotators. The
 * qualitative side measures what the validator had to fix on top of the
 * team's consensus. Both are counted in the same unit — the label
 * (fragment × dimension) — so the two figures can be read side by side:
 * how much the annotators disagreed, and how much of what they agreed
 * on did not survive the validator's review.
 *
 * The rules live here, pure and without a database, so the screen and
 * the sign-off that freezes them can never disagree.
 */

/** One sampled fragment, as the validator saw it. */
export type QualReview = {
  /** ¿El validador ya decidió sobre este fragmento? */
  reviewed: boolean;
  /**
   * Dimensions whose consensus label the validator had in front of them.
   * Only meaningful for reviewed fragments: this is the denominator.
   */
  dimensionIds: string[];
  /** Dimensions whose value the validator changed. */
  correctedDimensionIds: string[];
};

export type QualDimensionBreakdown = {
  dimensionId: string;
  /** Etiquetas de esta dimensión que el validador revisó. */
  comparable: number;
  /** De ellas, las que cambió. */
  corrected: number;
  /** corrected / comparable, in 0-1. */
  pct: number;
};

export type QualBreakdown = {
  /** Fragmentos de la muestra. */
  sample: number;
  /** Fragmentos de la muestra ya revisados. */
  reviewed: number;
  /** Fragmentos revisados con al menos una corrección. */
  correctedFragments: number;
  /** Etiquetas revisadas (fragmento × dimensión). */
  reviewedLabels: number;
  /** Etiquetas corregidas: la discrepancia detectada. */
  correctedLabels: number;
  /**
   * % de etiquetas corregidas — la tasa de error cualitativa. Null when
   * there is nothing to divide by.
   */
  labelRate: number | null;
  /** % de fragmentos revisados con alguna corrección. */
  fragmentRate: number | null;
  /** Por dimensión, de la más discrepante a la menos. */
  byDimension: QualDimensionBreakdown[];
};

/**
 * The breakdown of a set of sampled fragments.
 *
 * Only reviewed fragments count towards the rates: a pending one has no
 * verdict yet, so including it would dilute the figure with work that
 * nobody has looked at.
 */
export function computeQualBreakdown(reviews: QualReview[]): QualBreakdown {
  const sample = reviews.length;
  const done = reviews.filter((r) => r.reviewed);

  let reviewedLabels = 0;
  let correctedLabels = 0;
  let correctedFragments = 0;

  const perDimension = new Map<string, { comparable: number; corrected: number }>();

  for (const r of done) {
    // A correction always implies the dimension was in front of the
    // validator; taking the union keeps `corrected` ≤ `comparable` even
    // if a correction arrives for a dimension that was never shown.
    const shown = new Set([...r.dimensionIds, ...r.correctedDimensionIds]);
    reviewedLabels += r.dimensionIds.length;
    correctedLabels += r.correctedDimensionIds.length;
    if (r.correctedDimensionIds.length > 0) correctedFragments++;

    const correctedSet = new Set(r.correctedDimensionIds);
    for (const dimensionId of shown) {
      const entry = perDimension.get(dimensionId) ?? { comparable: 0, corrected: 0 };
      entry.comparable++;
      if (correctedSet.has(dimensionId)) entry.corrected++;
      perDimension.set(dimensionId, entry);
    }
  }

  const byDimension: QualDimensionBreakdown[] = Array.from(perDimension.entries())
    .map(([dimensionId, e]) => ({
      dimensionId,
      comparable: e.comparable,
      corrected: e.corrected,
      pct: e.comparable ? e.corrected / e.comparable : 0,
    }))
    .sort((a, b) => b.pct - a.pct || a.dimensionId.localeCompare(b.dimensionId));

  return {
    sample,
    reviewed: done.length,
    correctedFragments,
    reviewedLabels,
    correctedLabels,
    labelRate: reviewedLabels ? correctedLabels / reviewedLabels : null,
    fragmentRate: done.length ? correctedFragments / done.length : null,
    byDimension,
  };
}

/**
 * Does a team's discrepancy go over the threshold the project admits?
 *
 * The comparison is the same one the quantitative validation applies to
 * its error rate: at the threshold the team is already over it. A rate
 * that could not be computed (no sample reviewed yet) is never over.
 */
export function exceedsQualThreshold(rate: number | null, threshold: number): boolean {
  if (rate === null || !Number.isFinite(rate)) return false;
  return rate >= threshold;
}

/**
 * Can this validation be closed (signed off)?
 *
 * Closing means "the 10% has been reviewed": a sample with fragments
 * still pending is not a finished job, and certifying it would freeze a
 * figure that is still moving.
 */
export function canCloseQualValidation(b: {
  sample: number; reviewed: number;
}): { ok: boolean; error?: string } {
  if (b.sample === 0) return { ok: false, error: 'Este equipo todavía no tiene muestra.' };
  if (b.reviewed < b.sample) {
    const pending = b.sample - b.reviewed;
    return {
      ok: false,
      error: `Quedan ${pending} fragmento${pending === 1 ? '' : 's'} por revisar antes de cerrar la validación.`,
    };
  }
  return { ok: true };
}
