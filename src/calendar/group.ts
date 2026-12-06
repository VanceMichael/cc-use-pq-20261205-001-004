import type {Actor, Context, FittingGroup, GroupMember, GroupSegment} from '../model.js';
import type {Ledger} from '../ledger.js';
import {atLocation, boolean, choice, Fault, key, list, number, object, requireThat, role, text, time, unique} from '../input.js';
import {book} from './booking.js';
import {segmentIssues, type SegmentPlanInput} from './occupancy.js';

function loadGroup(store: Ledger, raw: unknown): FittingGroup {
  return store.get('groups', key(raw, '关联试身组'));
}

function recomputeState(group: FittingGroup) {
  if (group.segments.every(s => s.state === 'done')) group.state = 'completed';
  else if (group.segments.every(s => s.state === 'cancelled')) group.state = 'cancelled';
  else if (group.segments.some(s => s.state === 'done')) group.state = 'partial';
  else group.state = 'planned';
}

interface DraftSegment {
  segment: GroupSegment;
  plan: SegmentPlanInput;
}

/**
 * 建立一组关联试身。每位成员仍持有自己的试身预约（独立到店/取消），每个环节
 * （单独办理或共同环节）都锚定一张成员预约作为同一块资源，并通过统一的时段
 * 核对：无障碍要求、班次人员、房间开放与所有已确认预约都必须同时成立。
 */
export function groupCreate(store: Ledger, ctx: Context, raw: unknown, staff: ReadonlyMap<string, Actor>) {
  role(ctx.actor, 'desk', 'fitter', 'manager');
  const d = object(raw, ['id', 'location', 'title', 'person', 'members', 'segments']);
  const location = key(d.location, '门店');
  atLocation(ctx.actor, location);
  const id = key(d.id, '关联试身组');
  requireThat(!store.find('groups', id), 'duplicate', '关联组编号已用：' + id, 400);
  const title = text(d.title, '组名');
  const sharedPerson = key(d.person, '共用量体师');
  const worker = staff.get(sharedPerson);
  requireThat(worker && worker.role === 'fitter' && worker.location === location,
    'group-staff', '共用人员须是本门店试身岗', 400);

  const linkedVisits = new Set<string>();
  const existingSegmentIds = new Set<string>();
  for (const prior of store.list('groups')) {
    for (const m of prior.members) linkedVisits.add(m.visit);
    for (const s of prior.segments) existingSegmentIds.add(s.id);
  }

  const members: GroupMember[] = [];
  const memberIds = new Set<string>();
  const memberOrders = new Set<string>();
  for (const rawMember of list(d.members, 2, 8, (v: unknown) => v)) {
    const m = object(rawMember, ['id', 'order', 'accessible', 'visit']);
    const mid = key(m.id, '成员编号');
    requireThat(!memberIds.has(mid), 'group-member', '成员编号重复：' + mid);
    memberIds.add(mid);
    const orderId = key(m.order, '成员订单');
    requireThat(!memberOrders.has(orderId), 'group-member', '关联组内每位顾客须有独立订单');
    memberOrders.add(orderId);
    const order = store.get('orders', orderId);
    requireThat(order.location === location, 'group-location', '成员订单不属于该门店');
    const accessible = boolean(m.accessible, '无障碍需求');
    const visitId = key(m.visit, '成员到店预约');
    requireThat(!linkedVisits.has(visitId), 'group-linked', '到店预约 ' + visitId + ' 已关联其他试身组');
    const visit = store.get('appointments', visitId);
    requireThat(visit.order === orderId && visit.type === 'fitting',
      'group-visit', '成员预约须是该订单的试身预约');
    requireThat(visit.state === 'booked' || visit.state === 'checked-in',
      'group-visit-state', '成员预约已结束，不能加入新关联组');
    members.push({id: mid, order: orderId, accessible, visit: visitId});
  }

  const drafts: DraftSegment[] = [];
  const segmentIds = new Set<string>();
  const visitBackers = new Map<string, string>();
  for (const rawSegment of list(d.segments, 1, 12, (v: unknown) => v)) {
    const s = object(rawSegment,
      ['id', 'kind', 'title', 'memberIds', 'garments', 'bay', 'starts', 'ends', 'visit'], ['person']);
    const sid = key(s.id, '环节编号');
    requireThat(!segmentIds.has(sid) && !existingSegmentIds.has(sid),
      'group-segment', '环节编号重复：' + sid);
    segmentIds.add(sid);
    const kind = choice(s.kind, ['solo', 'joint'], '环节类型');
    const segmentTitle = text(s.title, '环节名称');
    const sMemberIds = unique(list(s.memberIds, 1, 8, (v: unknown) => key(v, '环节成员')), v => v);
    for (const mid of sMemberIds) requireThat(memberIds.has(mid), 'group-member', '环节包含未登记成员：' + mid);
    requireThat(kind === 'joint' ? sMemberIds.length >= 2 : sMemberIds.length === 1, 'group-kind',
      kind === 'joint' ? '共同环节至少需要两位成员' : '单独环节只能有一位成员');
    const refs = unique(list(s.garments, 1, 20, (v: unknown) => {
      const g = object(v, ['order', 'garment']);
      return {order: key(g.order, '衣件订单'), garment: number(g.garment, '衣件序号', 1, 5)};
    }), g => g.order + ':' + g.garment);
    const memberByOrder = new Map(members.map(m => [m.order, m]));
    for (const ref of refs) {
      const m = memberByOrder.get(ref.order);
      requireThat(m && sMemberIds.includes(m.id), 'group-garment',
        '衣件 ' + ref.order + '#' + ref.garment + ' 不属于该环节的参与成员');
    }
    for (const mid of sMemberIds) {
      const m = members.find(x => x.id === mid)!;
      requireThat(refs.some(r => r.order === m.order), 'group-garment', '参与成员在该环节没有可办衣件');
    }
    const bay = key(s.bay, '环节房间');
    const person = s.person === undefined ? sharedPerson : key(s.person, '环节人员');
    const segmentWorker = staff.get(person);
    requireThat(segmentWorker && segmentWorker.role === 'fitter' && segmentWorker.location === location,
      'group-staff', '环节人员须是本门店试身岗', 400);
    const starts = time(s.starts, '环节开始');
    const ends = time(s.ends, '环节结束');
    requireThat(ends > starts, 'group-time', '环节结束须晚于开始');
    const visitId = key(s.visit, '环节锚点预约');
    const visit = store.get('appointments', visitId);
    requireThat(visit.type === 'fitting', 'group-visit', '锚点预约须为试身用途');
    const anchorMember = members.find(m => m.visit === visitId);
    requireThat(anchorMember && sMemberIds.includes(anchorMember.id),
      'group-visit', '锚点预约必须属于本环节的参与成员');
    requireThat(visit.bay === bay && visit.person === person && visit.starts === starts && visit.ends === ends,
      'group-anchor', '环节资源须与锚点预约的房间、人员和时间完全一致');
    requireThat(!visitBackers.has(visitId), 'group-anchor', '一张到店预约只能锚定一个环节');
    visitBackers.set(visitId, sid);
    const accessible = sMemberIds.some(mid => members.find(m => m.id === mid)!.accessible);
    const segment: GroupSegment = {
      id: sid, kind, title: segmentTitle, memberIds: sMemberIds, garments: refs,
      bay, person, starts, ends, accessible, state: 'planned', visit: visitId, reason: null, moves: []
    };
    drafts.push({segment, plan: {bay, person, starts, ends, accessible, at: ctx.at, refs, visit: visitId}});
  }
  for (const member of members) {
    requireThat(visitBackers.has(member.visit), 'group-visit', '成员的到店预约须锚定至少一个环节');
  }
  for (const draft of drafts) {
    const siblings = drafts.filter(x => x.segment.id !== draft.segment.id)
      .map(x => ({id: x.segment.id, bay: x.segment.bay, person: x.segment.person,
        starts: x.segment.starts, ends: x.segment.ends}));
    const issues = segmentIssues(store, location, draft.plan, {skipSegmentId: draft.segment.id, siblings});
    requireThat(!issues.length, 'group-invalid', '关联环节不可用：' + issues.join(', '));
  }

  const group: FittingGroup = {
    id, location, title, person: sharedPerson, state: 'planned', revision: 1,
    createdAt: ctx.at, updatedAt: ctx.at, members, segments: drafts.map(d => d.segment)
  };
  store.insert('groups', group, location);
  return group;
}

/**
 * 改变某个环节（通常是为了先接待先到者而挪动共同环节）。改期仍走统一核对：
 * 无障碍房间必须继续满足，所有已确认预约（含下一组）不得被挤占。仍处于 booked
 * 的镜像锚点预约会同步改到新块并递增其修订；已到店的锚点拒绝直接改期。
 */
export function groupMove(store: Ledger, ctx: Context, raw: unknown) {
  role(ctx.actor, 'desk', 'fitter', 'manager');
  const d = object(raw, ['id', 'revision', 'segment', 'bay', 'starts', 'ends', 'reason'], ['person']);
  const group = loadGroup(store, d.id);
  requireThat(group.revision === d.revision, 'group-stale', '关联组已变动，请读取最新修订');
  const segment = group.segments.find(s => s.id === key(d.segment, '环节'));
  requireThat(segment, 'group-segment', '关联组没有该环节', 404);
  requireThat(segment.state === 'planned', 'group-state', '该环节已办结或取消，不能改期');
  const reason = text(d.reason, '改期说明');
  const bay = key(d.bay, '环节房间');
  const person = d.person === undefined ? segment.person : key(d.person, '环节人员');
  const starts = time(d.starts, '环节开始');
  const ends = time(d.ends, '环节结束');
  const issues = segmentIssues(store, group.location, {
    bay, person, starts, ends, accessible: segment.accessible, at: ctx.at,
    refs: segment.garments, visit: segment.visit
  }, {skipSegmentId: segment.id});
  requireThat(!issues.length, 'group-invalid', '环节改期被拒：' + issues.join(', '));

  const from = {bay: segment.bay, person: segment.person, starts: segment.starts, ends: segment.ends};
  if (segment.visit) {
    const anchor = store.find('appointments', segment.visit);
    if (anchor && anchor.state === 'checked-in') {
      throw new Fault('group-occupied', '锚点预约已实际到店，须先办结或用新预约加入', 409);
    }
  }
  segment.moves.push({at: ctx.at, actor: ctx.actor.id, reason, via: 'move', from,
    to: {bay, person, starts, ends}, replacedVisit: null});
  segment.bay = bay;
  segment.person = person;
  segment.starts = starts;
  segment.ends = ends;
  if (segment.visit) {
    const anchor = store.find('appointments', segment.visit);
    if (anchor && anchor.state === 'booked') {
      store.update('appointments', {...anchor, bay, person, starts, ends,
        accessible: segment.accessible, revision: anchor.revision + 1});
    }
  }
  group.revision += 1;
  group.updatedAt = ctx.at;
  store.update('groups', group);
  return {group, segment};
}

// 注：错误统一使用 input.Fault，由 HTTP 层映射为对应状态码。

/**
 * 超时/缺席的顾客迟来后，用一张全新的独立预约在“新的可用房间”加入指定环节。
 * 旧的 missed/cancelled 预约保留为事实记录；只有该成员参与的目标环节被重排，
 * 不依赖该成员的单独环节保持不动。新预约仍走完整 visit-book 核对与到店流程。
 */
export function groupJoin(store: Ledger, ctx: Context, raw: unknown) {
  role(ctx.actor, 'desk', 'manager');
  const d = object(raw,
    ['id', 'revision', 'member', 'segment', 'visit', 'bay', 'person', 'starts', 'ends', 'reason']);
  const group = loadGroup(store, d.id);
  requireThat(group.revision === d.revision, 'group-stale', '关联组已变动，请读取最新修订');
  const member = group.members.find(m => m.id === key(d.member, '成员'));
  requireThat(member, 'group-member', '关联组没有该成员', 404);
  const segment = group.segments.find(s => s.id === key(d.segment, '环节'));
  requireThat(segment, 'group-segment', '关联组没有该环节', 404);
  requireThat(segment.state === 'planned', 'group-state', '该环节已办结或取消');
  requireThat(segment.memberIds.includes(member.id), 'group-member', '该成员不参与此环节');
  const oldVisit = store.get('appointments', member.visit);
  requireThat(oldVisit.state === 'missed' || oldVisit.state === 'cancelled',
    'group-join-state', '成员原到店预约仍在办，应直接办理到店');
  const newVisitId = key(d.visit, '新到店预约');
  requireThat(!store.find('appointments', newVisitId), 'duplicate', '预约编号已用：' + newVisitId, 400);
  const bay = key(d.bay, '新房间');
  const person = key(d.person, '环节人员');
  const starts = time(d.starts, '加入时间开始');
  const ends = time(d.ends, '加入时间结束');
  const reason = text(d.reason, '迟来加入说明');
  const issues = segmentIssues(store, group.location, {
    bay, person, starts, ends, accessible: segment.accessible, at: ctx.at,
    refs: segment.garments, visit: newVisitId
  }, {skipSegmentId: segment.id});
  requireThat(!issues.length, 'group-invalid', '迟来加入被拒：' + issues.join(', '));

  const from = {bay: segment.bay, person: segment.person, starts: segment.starts, ends: segment.ends};
  segment.moves.push({at: ctx.at, actor: ctx.actor.id, reason, via: 'join', from,
    to: {bay, person, starts, ends}, replacedVisit: member.visit});
  segment.bay = bay;
  segment.person = person;
  segment.starts = starts;
  segment.ends = ends;
  segment.visit = newVisitId;
  member.visit = newVisitId;
  group.revision += 1;
  group.updatedAt = ctx.at;
  store.update('groups', group);

  const visit = book(store, ctx, {
    id: newVisitId, order: member.order, type: 'fitting', bay, person, starts, ends,
    accessible: member.accessible
  });
  return {group, visit};
}

/** 取消某个环节（例如共同环节确认无法凑齐）；成员的独立预约与其他环节不受影响。 */
export function groupSegmentCancel(store: Ledger, ctx: Context, raw: unknown) {
  role(ctx.actor, 'desk', 'manager');
  const d = object(raw, ['id', 'revision', 'segment', 'reason']);
  const group = loadGroup(store, d.id);
  requireThat(group.revision === d.revision, 'group-stale', '关联组已变动，请读取最新修订');
  const segment = group.segments.find(s => s.id === key(d.segment, '环节'));
  requireThat(segment, 'group-segment', '关联组没有该环节', 404);
  requireThat(segment.state === 'planned', 'group-state', '该环节已办结或取消');
  segment.state = 'cancelled';
  segment.reason = text(d.reason, '取消原因');
  recomputeState(group);
  group.revision += 1;
  group.updatedAt = ctx.at;
  store.update('groups', group);
  return {group, segment};
}

/** 环节办结：每件列入环节的衣件都必须有带本环节标记的真实试身记录。 */
export function groupFinish(store: Ledger, ctx: Context, raw: unknown) {
  role(ctx.actor, 'fitter', 'manager');
  const d = object(raw, ['id', 'revision', 'segment'], ['note']);
  const group = loadGroup(store, d.id);
  requireThat(group.revision === d.revision, 'group-stale', '关联组已变动，请读取最新修订');
  const segment = group.segments.find(s => s.id === key(d.segment, '环节'));
  requireThat(segment, 'group-segment', '关联组没有该环节', 404);
  requireThat(segment.state === 'planned', 'group-state', '该环节已办结或取消');
  const evidence = segment.garments.map(ref => {
    const rows = store.list('fittings', ref.order)
      .filter(f => f.garment === ref.garment && f.segment === segment.id)
      .sort((a, b) => a.round - b.round);
    const last = rows.at(-1);
    requireThat(last, 'segment-evidence',
      '衣件 ' + ref.order + '#' + ref.garment + ' 尚未登记本环节试身结果');
    return {order: ref.order, garment: ref.garment, fitting: last.id, outcome: last.outcome, round: last.round};
  });
  segment.state = 'done';
  recomputeState(group);
  group.revision += 1;
  group.updatedAt = ctx.at;
  store.update('groups', group);
  return {group, segment, evidence};
}

/** 供 fitting 命令复用的关联环节校验：带 group/segment 标记的试身必须落在对应环节的衣件与成员范围内。 */
export function segmentFittingContext(store: Ledger, raw: {
  group: unknown; segment: unknown; order: string; garment: number; slot: unknown;
}) {
  requireThat(raw.group !== undefined && raw.segment !== undefined,
    'group-fitting', '关联试身须同时给出 group 与 segment', 400);
  const group = store.get('groups', key(raw.group, '关联试身组'));
  const segment = group.segments.find(s => s.id === key(raw.segment, '环节'));
  requireThat(segment, 'group-segment', '关联组没有该环节', 404);
  requireThat(segment.state === 'planned', 'segment-state', '环节已办结或取消，不能再登记试身');
  const ref = segment.garments.find(r => r.order === raw.order && r.garment === raw.garment);
  requireThat(ref, 'segment-garment', '该衣件不属于此关联环节');
  const member = group.members.find(m => m.order === raw.order);
  requireThat(member && segment.memberIds.includes(member.id), 'segment-member', '该顾客不参与此环节');
  return {group, segment};
}

export function groupList(store: Ledger, location: string) {
  return store.list('groups', location)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

export function groupView(store: Ledger, id: string, at: number) {
  const group = store.get('groups', key(id, '关联试身组'));
  const appointments = new Map(store.list('appointments').map(a => [a.id, a]));
  const orders = new Map(store.list('orders').map(o => [o.id, o]));
  const members = group.members.map(m => {
    const visit = m.visit ? appointments.get(m.visit) ?? null : null;
    const order = orders.get(m.order);
    return {
      id: m.id, order: m.order, customer: order?.customer ?? null, accessible: m.accessible,
      visit: m.visit, visitState: visit?.state ?? null, arrivedAt: visit?.arrivedAt ?? null,
      completedAt: visit?.completedAt ?? null, revision: visit?.revision ?? null
    };
  });
  const segments = group.segments.map(s => {
    const garments = s.garments.map(ref => {
      const rows = store.list('fittings', ref.order)
        .filter(f => f.garment === ref.garment && f.segment === s.id)
        .sort((a, b) => a.round - b.round);
      const last = rows.at(-1) ?? null;
      return {
        ...ref, fulfilled: rows.length > 0, round: last?.round ?? 0,
        outcome: last?.outcome ?? null, fittingIds: rows.map(f => f.id)
      };
    });
    const missingGarments = garments.filter(g => !g.fulfilled)
      .map(g => ({order: g.order, garment: g.garment}));
    const absentMembers = s.memberIds.map(mid => group.members.find(m => m.id === mid)!)
      .map(m => {
        const v = appointments.get(m.visit);
        return {member: m.id, order: m.order, visit: m.visit, state: v?.state ?? null};
      })
      .filter(x => x.state === 'missed' || x.state === 'cancelled');
    const status = s.state === 'done' ? 'done'
      : absentMembers.length ? 'blocked'
        : missingGarments.length ? 'waiting' : 'ready';
    const anchor = s.visit ? appointments.get(s.visit) ?? null : null;
    return {
      id: s.id, kind: s.kind, title: s.title, memberIds: s.memberIds, accessible: s.accessible,
      bay: s.bay, person: s.person, starts: s.starts, ends: s.ends, state: s.state,
      reason: s.reason, moves: s.moves, status, garments, missingGarments, absentMembers,
      anchorVisit: anchor ? {id: anchor.id, state: anchor.state, arrivedAt: anchor.arrivedAt} : null
    };
  });
  const missingJoint = segments.filter(s => s.kind === 'joint' && s.state !== 'done')
    .flatMap(s => s.missingGarments.map(g => ({
      group: group.id, segment: s.id, segmentTitle: s.title, kind: 'joint' as const, ...g
    })));
  const soloProgress = segments.filter(s => s.kind === 'solo').flatMap(s =>
    s.garments.map(g => ({segment: s.id, segmentState: s.state, status: s.status, ...g})));
  return {at, group, state: group.state, members, segments, missingJoint, soloProgress};
}

export function groupSlots(store: Ledger, groupId: string, segmentId: string, at: number, raw: unknown) {
  const d = object(raw, ['from', 'until', 'length']);
  const group = store.get('groups', key(groupId, '关联试身组'));
  const segment = group.segments.find(s => s.id === key(segmentId, '环节'));
  requireThat(segment, 'group-segment', '关联组没有该环节', 404);
  const from = time(d.from, '查询开始');
  const until = time(d.until, '查询结束');
  const length = number(d.length, '预约长度分钟', 5, 240) * 60;
  requireThat(from >= at && until > from && until - from <= 7 * 86400,
    'calendar-range', '查询窗口须在七天内且不早于现在', 400);
  const bays = store.list('bays', group.location);
  const people = [...new Set(store.list('shifts')
    .filter(s => s.location === group.location && s.can.includes('fitting')).map(s => s.person))].sort();
  const results: Array<{ bay: string; person: string; starts: number; ends: number }> = [];
  for (let starts = from; starts + length <= until && results.length < 80; starts += 900) {
    for (const bay of bays) {
      for (const person of people) {
        const issues = segmentIssues(store, group.location, {
          bay: bay.id, person, starts, ends: starts + length, accessible: segment.accessible,
          at, refs: segment.garments, visit: segment.visit
        }, {skipSegmentId: segment.id});
        if (!issues.length) results.push({bay: bay.id, person, starts, ends: starts + length});
        if (results.length === 80) return results;
      }
    }
  }
  return results;
}

/** 订单生产视图用：返回某衣件所属的关联环节（优先已办结，其次在办）。 */
export function groupGarmentLink(store: Ledger, order: string, garment: number) {
  const links: Array<{ group: string; segment: string; title: string; kind: string;
    segmentState: string; groupState: string }> = [];
  for (const g of store.list('groups')) {
    for (const s of g.segments) {
      if (s.garments.some(r => r.order === order && r.garment === garment)) {
        links.push({group: g.id, segment: s.id, title: s.title, kind: s.kind,
          segmentState: s.state, groupState: g.state});
      }
    }
  }
  if (!links.length) return null;
  const rank = (l: (typeof links)[number]) => l.segmentState === 'done' ? 0 : l.segmentState === 'planned' ? 1 : 2;
  links.sort((a, b) => rank(a) - rank(b) || a.group.localeCompare(b.group) || a.segment.localeCompare(b.segment));
  return links[0];
}
