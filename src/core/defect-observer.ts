/**
 * Lightweight zero-dependency observer registry for newly recorded defects:
 * allows upper layers (e.g. lifecycle telemetry) to observe defect writes
 * without `src/journal/` importing `src/lifecycle/`.
 */

export type DefectObserver = (root: string, record: object) => void;

const defectObservers = new Set<DefectObserver>();

/** Register an observer invoked synchronously after a defect record is appended. Returns an unregister handle. */
export function registerDefectObserver(observer: DefectObserver): () => void {
  defectObservers.add(observer);
  return () => {
    defectObservers.delete(observer);
  };
}

/** Notify registered observers of a recorded defect; observer failures never interrupt the write. */
export function notifyDefectRecorded(root: string, record: object): void {
  for (const observer of defectObservers) {
    try {
      observer(root, record);
    } catch {
      // Observers (such as telemetry) are never part of the record's write.
    }
  }
}
