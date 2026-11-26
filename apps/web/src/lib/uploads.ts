/**
 * The rule that decides whether a corpus load can still be deleted.
 *
 * It lives here, and not in the view or in the action, because two places
 * need to agree on it: the list that draws the button and the server
 * that has the last word. If they ever drifted, the screen would offer
 * a deletion the server refuses.
 */

/** A package that already holds fragments of a load. */
export type UploadPackage = {
  /** Display code, e.g. `PK-A-001`. */
  code: string;
  /** Package status: 'draft', 'assigned', 'in_progress', … */
  status: string;
  /** How many annotators the package has been handed to. */
  assignments: number;
};

/** Everything the rule needs to know about a load. */
export type UploadState = {
  /** Packages that hold fragments of this load. */
  packages: UploadPackage[];
  /** Annotations already recorded on its fragments. */
  annotations: number;
};

/**
 * The packages that hold the load hostage: those already handed out.
 *
 * A package counts as handed out as soon as it has assignments or has
 * left the 'draft' state — that is when its fragments stop being a
 * pending load and start being somebody's work.
 */
export function lockedUploadPackages(packages: UploadPackage[]): UploadPackage[] {
  return packages.filter((p) => p.assignments > 0 || p.status !== 'draft');
}

/**
 * A load can be deleted while nothing of it has been assigned yet.
 *
 * The fix for a mistaken upload is to remove it *before* it reaches the
 * annotators: the annotations hang off those fragments, so deleting them
 * later would throw away real work. Annotations already recorded also
 * lock the load even if the package was unassigned in the meantime —
 * unassigning keeps the annotations, and so must this.
 */
export function isUploadDeletable(state: UploadState): boolean {
  return lockedUploadPackages(state.packages).length === 0 && state.annotations === 0;
}
