import type {Appointment, FittingGroup, GroupSegment, Order} from '../model.js';
import type {Ledger} from '../ledger.js';
import {overlap} from '../input.js';

const FAR_FUTURE = 4102444801;

export function appointmentActive(row: Appointment) {
  return row.state === 'booked' || row.state === 'checked-in';
}

/** Planned group segments still hold their room and fitter. Done/cancelled blocks release resources. */
export function activeSegmentRows(store: Ledger): Array<{ group: FittingGroup; segment: GroupSegment }> {
  const rows: Array<{ group: FittingGroup; segment: GroupSegment }> = [];
  for (const group of store.list('groups')) {
    for (const segment of group.segments) {
      if (segment.state === 'planned') rows.push({group, segment});
    }
  }
  return rows;
}

interface ResourceChoice {
  id?: string;
  bay: string;
  person: string;
  starts: number;
  ends: number;
  type: Appointment['type'];
  accessible: boolean;
}

function stageAllowed(order: Order, type: Appointment['type']) {
  if (type === 'measure') return order.state === 'intake';
  if (type === 'collection') return order.state === 'ready';
  return ['assembly', 'fitting'].includes(order.state);
}

/**
 * 普通预约的可行性核对：空间、班次、版型时长、承诺时间，以及与所有在办预约和
 * 关联组环节的资源冲突。关联环节若是本预约的镜像锚点（segment.visit === id 且
 * 资源完全一致），按同一块占用去重。
 */
export function scheduleProblems(store: Ledger, order: Order, at: number, choice: ResourceChoice): string[] {
  const {bay, person, starts, ends, type, accessible} = choice;
  const space = store.find('bays', bay);
  const problems: string[] = [];
  if (!stageAllowed(order, type)) problems.push('stage');
  if (starts < at || ends <= starts) problems.push('time');
  if (!space || space.location !== order.location || !space.supported.includes(type)) {
    problems.push('bay');
  } else {
    if (space.paused) problems.push('bay-paused');
    if (accessible && !space.accessible) problems.push('access');
    if (starts < space.opens || ends > space.closes) problems.push('outside-opening');
    const length = (ends - starts) / 60;
    if (length < space.minMinutes || length > space.maxMinutes) problems.push('length');
  }
  if (!store.list('shifts', person).some(r => r.location === order.location && r.can.includes(type) &&
      r.starts <= starts && r.ends >= ends)) {
    problems.push('shift');
  }
  if (type !== 'measure' && order.quote) {
    const quote = store.find('quotes', order.quote);
    const pattern = quote ? store.find('patterns', quote.pattern) : null;
    if (quote?.state === 'accepted' && pattern) {
      const minimum = type === 'collection' ? pattern.collectionMinutes : pattern.preparationMinutes;
      if (ends - starts < minimum * 60) problems.push('pattern-duration');
    }
    if (order.promisedAt !== null && ends > order.promisedAt) problems.push('promise');
  }
  for (const appointment of store.list('appointments')) {
    if (!appointmentActive(appointment) || appointment.id === choice.id) continue;
    if (appointment.order === order.id && appointment.type === type) problems.push('order-slot');
    const blockedThrough = appointment.state === 'checked-in' ? FAR_FUTURE : appointment.ends;
    if (!overlap(starts, ends, appointment.starts, blockedThrough)) continue;
    if (appointment.bay === bay) problems.push('bay-conflict');
    if (appointment.person === person) problems.push('person-conflict');
  }
  for (const {segment} of activeSegmentRows(store)) {
    const mirrored = segment.visit === choice.id && segment.bay === bay && segment.person === person &&
      segment.starts === starts && segment.ends === ends;
    if (mirrored) continue;
    if (!overlap(starts, ends, segment.starts, segment.ends)) continue;
    if (segment.bay === bay) problems.push('bay-conflict');
    if (segment.person === person) problems.push('person-conflict');
  }
  return [...new Set(problems)];
}

export interface SegmentPlanInput {
  bay: string;
  person: string;
  starts: number;
  ends: number;
  accessible: boolean;
  at: number;
  refs: Array<{ order: string; garment: number }>;
  /** 该环节的镜像锚点预约；核对时把它视为同一块占用。 */
  visit?: string | null;
}

export interface SegmentSiblingBlock {
  id: string;
  bay: string;
  person: string;
  starts: number;
  ends: number;
}

/**
 * 关联环节改期/新建时的核对。除与普通预约相同的空间、班次、时长、无障碍和承诺
 * 约束外，还要避开其他关联环节（含同组草稿环节）以及所有已确认预约。
 */
export function segmentIssues(store: Ledger, location: string, plan: SegmentPlanInput,
                              opts: { skipSegmentId?: string; siblings?: SegmentSiblingBlock[] } = {}): string[] {
  const {bay, person, starts, ends, accessible, at, refs} = plan;
  const space = store.find('bays', bay);
  const problems = new Set<string>();
  for (const ref of refs) {
    const order = store.find('orders', ref.order);
    if (!order || order.location !== location) {
      problems.add('order-location');
      continue;
    }
    if (!['assembly', 'fitting'].includes(order.state)) problems.add('stage');
    const quote = order.quote ? store.find('quotes', order.quote) : null;
    if (!quote || quote.state !== 'accepted') {
      problems.add('quote');
      continue;
    }
    if (!Number.isInteger(ref.garment) || ref.garment < 1 || ref.garment > quote.quantity) problems.add('garment');
    const pattern = store.find('patterns', quote.pattern);
    if (pattern && ends - starts < pattern.preparationMinutes * 60) problems.add('pattern-duration');
    if (order.promisedAt !== null && ends > order.promisedAt) problems.add('promise');
  }
  if (ends <= starts || starts < at) problems.add('time');
  if (!space || space.location !== location || !space.supported.includes('fitting')) {
    problems.add('bay');
  } else {
    if (space.paused) problems.add('bay-paused');
    if (accessible && !space.accessible) problems.add('access');
    if (starts < space.opens || ends > space.closes) problems.add('outside-opening');
    const length = (ends - starts) / 60;
    if (length < space.minMinutes || length > space.maxMinutes) problems.add('length');
  }
  if (!store.list('shifts', person).some(r => r.location === location && r.can.includes('fitting') &&
      r.starts <= starts && r.ends >= ends)) {
    problems.add('shift');
  }
  for (const appointment of store.list('appointments')) {
    if (!appointmentActive(appointment)) continue;
    if (plan.visit && appointment.id === plan.visit) continue;
    const blockedThrough = appointment.state === 'checked-in' ? FAR_FUTURE : appointment.ends;
    if (!overlap(starts, ends, appointment.starts, blockedThrough)) continue;
    if (appointment.bay === bay) problems.add('bay-conflict');
    if (appointment.person === person) problems.add('person-conflict');
  }
  for (const {segment} of activeSegmentRows(store)) {
    if (opts.skipSegmentId && segment.id === opts.skipSegmentId) continue;
    if (!overlap(starts, ends, segment.starts, segment.ends)) continue;
    if (segment.bay === bay) problems.add('bay-conflict');
    if (segment.person === person) problems.add('person-conflict');
  }
  for (const sibling of opts.siblings ?? []) {
    if (opts.skipSegmentId && sibling.id === opts.skipSegmentId) continue;
    if (!overlap(starts, ends, sibling.starts, sibling.ends)) continue;
    if (sibling.bay === bay) problems.add('bay-conflict');
    if (sibling.person === person) problems.add('person-conflict');
  }
  return [...problems];
}
