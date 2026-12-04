/**
 * Pure work-order shapes and folding logic (zero `node:*` imports, browser-safe).
 */

import { TERMINAL_STATES, type WorkRecord, type WorkState } from "./record-types.ts";

export interface WorkDamaged {
  file: string;
  line: number;
  reason: string;
}

export interface LoadedWork {
  /** Every readable work record across every session, oldest first. */
  records: WorkRecord[];
  damaged: WorkDamaged[];
}

/** One order as a reader sees it: the fold of its records in time order. */
export interface WorkOrder {
  id: string;
  objective: string;
  success: string;
  boundary: string;
  /** The session that owns it now. */
  owner: string;
  state: WorkState;
  /** When and by whom it was created. */
  at: string;
  session: string;
  agent: string;
  /** Every record about it after the order record, oldest first. */
  history: Exclude<WorkRecord, { kind: "order" }>[];
  /** The records the order record cites, when it cites any; its moves and close carry their own. */
  cites?: string[];
}

/** Every order, oldest first, folded from the loaded records; a record about an unknown order is skipped. */
export function foldOrders(loaded: LoadedWork): WorkOrder[] {
  const orders = new Map<string, WorkOrder>();
  for (const record of loaded.records) {
    if (record.kind === "order") {
      orders.set(record.id, {
        id: record.id,
        objective: record.objective,
        success: record.success,
        boundary: record.boundary,
        owner: record.owner,
        state: "open",
        at: record.at,
        session: record.session,
        agent: record.agent,
        history: [],
        ...(record.cites === undefined ? {} : { cites: record.cites }),
      });
      continue;
    }
    const order = orders.get(record.of);
    if (order === undefined) continue;
    order.history.push(record);
    if (record.kind === "owner") order.owner = record.owner;
    else order.state = record.state;
  }
  return [...orders.values()];
}

export function isTerminal(state: WorkState): boolean {
  return TERMINAL_STATES.includes(state);
}

/** The orders a session owns in a given state, oldest first. */
export function ownedIn(orders: readonly WorkOrder[], session: string, state: WorkState): WorkOrder[] {
  return orders.filter((order) => order.owner === session && order.state === state);
}

/** What the append settles about a record's work order. */
export interface WorkBinding {
  work?: string;
  binding: string;
}

/** The binding as one printed line, for the verbs and the hook. */
export function describeBinding(bound: WorkBinding): string {
  return bound.work === undefined ? `bound to no work order (${bound.binding.replace(/^none: /, "")})` : `bound to ${bound.work} (${bound.binding})`;
}
