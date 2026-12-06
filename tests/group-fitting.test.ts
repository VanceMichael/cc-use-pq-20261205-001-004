import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  finishWork,
  harness,
  measurements,
  pattern as patternBody,
  registerCalendar,
  roll as rollBody,
  room as roomBody,
  start,
} from './harness.js';
import type {Harness} from './harness.js';

// 时间轴（相对 harness 固定时钟 start=10000 秒）
const S = start;
const SOLO_START = S + 1200;         // 11200 甲先到，单独试上衣（r2）
const SOLO_END = SOLO_START + 1200;   // 12400
const JOINT_START = S + 2700;         // 12700 共同外套搭配（无障碍房 r1，共用 fit1）
const JOINT_END = JOINT_START + 1800; // 14500 乙的预约结束，也是下一组开始
const NEXT_START = JOINT_END;         // 14500 下一组已确认，背靠背占 r1/fit1
const NEXT_END = NEXT_START + 1200;    // 15700
const LATE_NOW = S + 6000;            // 16000 乙迟来
const LATE_START = S + 6200;          // 16200 新无障碍房 r3 的共同环节
const LATE_END = LATE_START + 1800;   // 18000

function groupPattern() {
  return patternBody('pg', 1, 1); // 规定 1 轮试身、准备 15 分钟
}
const silkRoll = () => rollBody('gsilk', 'silk', 'green', 20000, 600);
const liningRoll = () => rollBody('glining', 'lining', 'white', 20000, 600);
const accessibleRoom3 = () => roomBody('r3', true);

function visit(id: string, order: string, bay: string, person: string,
               starts: number, ends: number, accessible: boolean) {
  return {id, order, type: 'fitting' as const, bay, person, starts, ends, accessible};
}

function groupBody() {
  return {
    id: 'g1',
    location: 'bund',
    title: '甲乙礼服联试',
    person: 'fit1',
    members: [
      {id: 'jia', order: 'oA', accessible: false, visit: 'va'},
      {id: 'yi', order: 'oB', accessible: true, visit: 'vb'},
    ],
    segments: [
      {
        id: 'seg-top', kind: 'solo', title: '甲先试上衣',
        memberIds: ['jia'], garments: [{order: 'oA', garment: 1}],
        bay: 'r2', person: 'fit1', starts: SOLO_START, ends: SOLO_END, visit: 'va',
      },
      {
        id: 'seg-joint', kind: 'joint', title: '共同看外套搭配',
        memberIds: ['jia', 'yi'],
        garments: [{order: 'oA', garment: 2}, {order: 'oB', garment: 1}],
        bay: 'r1', person: 'fit1', starts: JOINT_START, ends: JOINT_END, visit: 'vb',
      },
    ],
  };
}

async function readyOrder(h: Harness, spec: {
  order: string; customer: string; profile: string; quote: string; garments: number;
}) {
  await h.command('desk1', 'order-open',
    {id: spec.order, customer: spec.customer, channel: 'counter', location: 'bund'});
  await h.command('fit1', 'measure', measurements(spec.profile, spec.customer));
  const offered = await h.command('desk1', 'quote-offer', {
    id: spec.quote, order: spec.order, profile: spec.profile, quantity: spec.garments,
    pattern: 'pg', expires: S + 7200, deadline: S + 50000,
  });
  await h.command('desk1', 'quote-accept', {order: spec.order, quote: spec.quote});
  await h.command('cash1', 'payment', {
    id: 'pay-' + spec.order, order: spec.order, amount: (offered as any).quote.deposit,
    method: 'card', externalRef: 'card-' + spec.order,
  });
  for (let garment = 1; garment <= spec.garments; garment += 1) {
    const pieces = (offered as any).pieces
      .filter((p: any) => p.garment === garment)
      .map((p: any) => p.id);
    await h.command('cut1', 'cut', {
      order: spec.order, garment, ticket: 'asm-' + spec.order + '-' + garment,
      assigned: 'cut1', checkedPieces: pieces,
    });
    await finishWork(h, 'asm-' + spec.order + '-' + garment, 'cut1');
  }
  return offered;
}

async function setupShop(h: Harness) {
  await registerCalendar(h); // r1 无障碍、r2 普通；fit1/fit2/desk1 班次
  await h.command('manager1', 'pattern-add', groupPattern());
  await h.command('stock1', 'roll-add', silkRoll());
  await h.command('stock1', 'roll-add', liningRoll());
  await readyOrder(h, {order: 'oA', customer: 'jia', profile: 'mA', quote: 'qA', garments: 2});
  await readyOrder(h, {order: 'oB', customer: 'yi', profile: 'mB', quote: 'qB', garments: 1});
  await readyOrder(h, {order: 'oN', customer: 'next', profile: 'mN', quote: 'qN', garments: 1});
}

async function bookInitialVisits(h: Harness) {
  await h.command('desk1', 'visit-book', visit('va', 'oA', 'r2', 'fit1', SOLO_START, SOLO_END, false));
  await h.command('desk1', 'visit-book', visit('vb', 'oB', 'r1', 'fit1', JOINT_START, JOINT_END, true));
  // 下一组已确认：同一无障碍房、同一量体师，紧接共同环节
  await h.command('desk1', 'visit-book', visit('vn', 'oN', 'r1', 'fit1', NEXT_START, NEXT_END, true));
}

async function groupView(h: Harness, id = 'g1'): Promise<any> {
  return h.query('desk1', 'groups/' + id);
}

async function appointmentStatus(h: Harness, order: string, id: string) {
  const summary = await h.query('desk1', `orders/${order}/summary`);
  return (summary.appointment as any[]).find(a => a.id === id);
}

test('场景一：甲已单独试穿并转后工，乙超时，下一组无空档时共同环节不能被挤占', async t => {
  const h = await harness();
  t.after(h.cleanup);
  await setupShop(h);
  await bookInitialVisits(h);

  const group = await h.command('desk1', 'group-create', groupBody());
  assert.equal(group.id, 'g1');
  assert.equal(group.revision, 1);
  assert.equal(group.state, 'planned');
  assert.deepEqual(group.members.map((m: any) => m.id), ['jia', 'yi']);

  // 关联组一旦建立，新的普通预约也不能抢占共同环节的房间与人员
  await h.command('desk1', 'order-open',
    {id: 'oX', customer: 'x', channel: 'counter', location: 'bund'});
  const steal = await h.command('fit1', 'visit-book',
    visit('vx', 'oX', 'r1', 'fit1', JOINT_START, JOINT_END, false), 'appointment-invalid');
  assert.match(steal.message, /bay-conflict/);
  assert.match(steal.message, /person-conflict/);

  // 甲提前 100 秒到店，在 r2 单独试上衣
  h.advance(SOLO_START - 100);
  const arrivedA = await h.command('desk1', 'visit-arrive', {id: 'va', revision: 1});
  assert.equal(arrivedA.state, 'checked-in');
  assert.equal(arrivedA.arrivedAt, SOLO_START - 100);

  // 上衣试穿通过（带 seg-top 标记），随即为这件已单独试过的衣件开收尾工票
  const soloFit = await h.command('fit1', 'fitting', {
    id: 'fA-top', order: 'oA', slot: 'va', garment: 1, profile: 'mA',
    outcome: 'pass', adjustments: [], group: 'g1', segment: 'seg-top',
  });
  assert.equal(soloFit.fitting.segment, 'seg-top');
  assert.equal(soloFit.fitting.round, 1);
  const finishA1 = await h.command('cut1', 'finish-issue',
    {order: 'oA', garment: 1, ticket: 'finA1', assigned: 'cut1'});
  assert.equal(finishA1.phase, 'finish');
  await finishWork(h, 'finA1', 'cut1');

  // 甲的单独到店预约办结（试身结果已登记）
  const closedA = await h.command('fit1', 'visit-close',
    {id: 'va', revision: 2, outcome: 'finished', reason: '甲上衣单独试穿通过，收尾工票已发'});
  assert.equal(closedA.state, 'finished');

  // 单独环节办结；组进入 partial，共同环节缺件被明确列出
  const topDone = await h.command('fit1', 'group-segment-finish',
    {id: 'g1', revision: 1, segment: 'seg-top'});
  assert.equal(topDone.segment.state, 'done');
  assert.equal(topDone.group.state, 'partial');
  let view = await groupView(h);
  assert.equal(view.state, 'partial');
  assert.deepEqual(view.missingJoint.map((x: any) => [x.order, x.garment, x.segment]),
    [['oA', 2, 'seg-joint'], ['oB', 1, 'seg-joint']]);
  const top = view.segments.find((s: any) => s.id === 'seg-top');
  assert.equal(top.status, 'done');
  assert.deepEqual(top.missingGarments, []);

  // 订单生产视图同样标注：oA#1 属已完成的单独环节，oA#2 仍缺共同环节
  const productionA = await h.query('cut1', 'orders/oA/production');
  assert.equal(productionA.garments[0].groupSegment.segment, 'seg-top');
  assert.equal(productionA.garments[0].groupSegment.segmentState, 'done');
  assert.equal(productionA.garments[1].groupSegment.segment, 'seg-joint');
  assert.equal(productionA.garments[1].groupSegment.segmentState, 'planned');

  // 乙在共同环节结束时仍未到，按事实记超时（missed 必须等预约结束）
  h.advance(JOINT_END);
  const missedB = await h.command('desk1', 'visit-close',
    {id: 'vb', revision: 1, outcome: 'missed', reason: '乙路上超时，未能参加共同搭配'});
  assert.equal(missedB.state, 'missed');
  view = await groupView(h);
  const joint = view.segments.find((s: any) => s.id === 'seg-joint');
  assert.equal(joint.status, 'blocked');
  assert.deepEqual(joint.absentMembers.map((m: any) => m.member), ['yi']);
  assert.equal(view.members.find((m: any) => m.id === 'yi').visitState, 'missed');

  // 紧接的下一组 vn 已确认占满 r1/fit1；把共同环节塞进该窗口必须被拒绝，
  // 且失败回滚：组修订与原环节资源不变，下一组预约也不受影响。
  const crowded = await h.command('desk1', 'group-move', {
    id: 'g1', revision: 2, segment: 'seg-joint', bay: 'r1', person: 'fit1',
    starts: NEXT_START, ends: NEXT_END, reason: '想把共同环节并入下一组空档',
  }, 'group-invalid');
  assert.match(crowded.message, /bay-conflict/);
  assert.match(crowded.message, /person-conflict/);

  view = await groupView(h);
  assert.equal(view.group.revision, 2);
  const jointAfter = view.segments.find((s: any) => s.id === 'seg-joint');
  assert.equal(jointAfter.bay, 'r1');
  assert.equal(jointAfter.starts, JOINT_START);
  assert.equal(jointAfter.ends, JOINT_END);
  assert.equal(jointAfter.moves.length, 0);
  const vn = await appointmentStatus(h, 'oN', 'vn');
  assert.equal(vn.status, 'booked');
  assert.equal(vn.starts, NEXT_START);
  assert.equal(vn.ends, NEXT_END);

  // 紧凑窗口（恰好等于下一组时长）查不到任何可行环节
  const tight = await h.query('desk1',
    `groups/g1/slots?segment=seg-joint&from=${NEXT_START}&until=${NEXT_END}&length=20`);
  assert.deepEqual(tight, []);

  // 无障碍要求没有被绕过：改到普通房 r2 同样被拒
  const noAccess = await h.command('desk1', 'group-move', {
    id: 'g1', revision: 2, segment: 'seg-joint', bay: 'r2', person: 'fit1',
    starts: S + 4600, ends: S + 6400, reason: '先找个普通房凑合',
  }, 'group-invalid');
  assert.match(noAccess.message, /access/);

  // 已单独完成的上衣收尾工票保持 done，没有因共同环节缺席而回退
  const workroom = await h.query('cut1', 'workroom/bund?until=' + (S + 60000));
  assert.ok(!workroom.tickets.some((t: any) => t.id === 'finA1' && t.state !== 'done'));
});

test('场景二：迟来的乙在新启用的无障碍房 r3 经新预约加入共同环节并办结', async t => {
  const h = await harness();
  t.after(h.cleanup);
  await setupShop(h);
  await bookInitialVisits(h);
  await h.command('desk1', 'group-create', groupBody());

  // 甲先到并完成单独上衣试穿与后工
  h.advance(SOLO_START - 100);
  await h.command('desk1', 'visit-arrive', {id: 'va', revision: 1});
  await h.command('fit1', 'fitting', {
    id: 'fA-top', order: 'oA', slot: 'va', garment: 1, profile: 'mA',
    outcome: 'pass', adjustments: [], group: 'g1', segment: 'seg-top',
  });
  await h.command('cut1', 'finish-issue',
    {order: 'oA', garment: 1, ticket: 'finA1', assigned: 'cut1'});
  await finishWork(h, 'finA1', 'cut1');
  await h.command('fit1', 'visit-close',
    {id: 'va', revision: 2, outcome: 'finished', reason: '甲上衣试穿完成'});
  await h.command('fit1', 'group-segment-finish',
    {id: 'g1', revision: 1, segment: 'seg-top'});

  // 乙超时记 missed；挤占下一组的尝试被拒（与场景一同一道闸）
  h.advance(JOINT_END);
  await h.command('desk1', 'visit-close',
    {id: 'vb', revision: 1, outcome: 'missed', reason: '乙迟到'});
  await h.command('desk1', 'group-move', {
    id: 'g1', revision: 2, segment: 'seg-joint', bay: 'r1', person: 'fit1',
    starts: NEXT_START, ends: NEXT_END, reason: '尝试并入下一组',
  }, 'group-invalid');

  // 门店新启用一间无障碍房 r3（新的可用房间）
  await h.command('manager1', 'room-add', accessibleRoom3());

  // 改期查询能在 r3/fit1 找到新窗口
  h.advance(LATE_NOW);
  const options = await h.query('desk1',
    `groups/g1/slots?segment=seg-joint&from=${LATE_NOW}&until=${LATE_END + 3600}&length=30`);
  assert.ok(options.some((o: any) => o.bay === 'r3' && o.person === 'fit1'),
    '新无障碍房 r3 应给出可行时段：' + JSON.stringify(options));

  // 乙以一张全新的独立预约在 r3 加入；旧 vb 保留为 missed 事实
  const joined = await h.command('desk1', 'group-join', {
    id: 'g1', revision: 2, member: 'yi', segment: 'seg-joint',
    visit: 'vb2', bay: 'r3', person: 'fit1', starts: LATE_START, ends: LATE_END,
    reason: '乙迟到，安排新无障碍房 r3 完成共同外套搭配',
  });
  assert.equal(joined.group.revision, 3);
  assert.equal(joined.visit.id, 'vb2');
  assert.equal(joined.visit.state, 'booked');
  const jointSeg = joined.group.segments.find((s: any) => s.id === 'seg-joint');
  assert.equal(jointSeg.bay, 'r3');
  assert.equal(jointSeg.visit, 'vb2');
  assert.equal(jointSeg.accessible, true);
  assert.equal(jointSeg.moves.at(-1).via, 'join');
  assert.equal(jointSeg.moves.at(-1).replacedVisit, 'vb');
  assert.equal(joined.group.members.find((m: any) => m.id === 'yi').visit, 'vb2');
  const oldB = await appointmentStatus(h, 'oB', 'vb');
  assert.equal(oldB.status, 'missed');

  // 乙在新房间按标准到店流程实际到店（新预约修订号 1 -> 2）
  h.advance(LATE_START);
  const arrivedB = await h.command('desk1', 'visit-arrive', {id: 'vb2', revision: 1});
  assert.equal(arrivedB.state, 'checked-in');
  assert.equal(arrivedB.arrivedAt, LATE_START);

  // 共同环节：甲的外套（oA#2）与乙的礼服（oB#1）分别登记带 seg-joint 标记的试身
  const jointA = await h.command('fit1', 'fitting', {
    id: 'fA-joint', order: 'oA', slot: 'vb2', garment: 2, profile: 'mA',
    outcome: 'pass', adjustments: [], group: 'g1', segment: 'seg-joint',
  });
  assert.equal(jointA.fitting.group, 'g1');
  assert.equal(jointA.fitting.segment, 'seg-joint');
  const jointB = await h.command('fit1', 'fitting', {
    id: 'fB-joint', order: 'oB', slot: 'vb2', garment: 1, profile: 'mB',
    outcome: 'pass', adjustments: [], group: 'g1', segment: 'seg-joint',
  });
  assert.equal(jointB.fitting.segment, 'seg-joint');

  // 同一环节同一衣件重复登记被拒
  await h.command('fit1', 'fitting', {
    id: 'fA-joint-dup', order: 'oA', slot: 'vb2', garment: 2, profile: 'mA',
    outcome: 'pass', adjustments: [], group: 'g1', segment: 'seg-joint',
  }, 'fitting-repeat');

  const finishedJoint = await h.command('fit1', 'group-segment-finish',
    {id: 'g1', revision: 3, segment: 'seg-joint'});
  assert.equal(finishedJoint.segment.state, 'done');
  assert.equal(finishedJoint.group.state, 'completed');
  assert.equal(finishedJoint.group.revision, 4);
  assert.deepEqual(finishedJoint.evidence.map((e: any) => [e.order, e.garment, e.outcome]),
    [['oA', 2, 'pass'], ['oB', 1, 'pass']]);

  const view = await groupView(h);
  assert.equal(view.state, 'completed');
  assert.deepEqual(view.missingJoint, []);
  assert.equal(view.segments.every((s: any) => s.status === 'done'), true);
  assert.equal(view.members.find((m: any) => m.id === 'yi').visitState, 'checked-in');

  // 共同环节完成后，两件共同衣件也能接着发收尾工票进入后工
  await h.command('cut1', 'finish-issue', {order: 'oA', garment: 2, ticket: 'finA2', assigned: 'cut1'});
  await finishWork(h, 'finA2', 'cut1');
  await h.command('cut1', 'finish-issue', {order: 'oB', garment: 1, ticket: 'finB1', assigned: 'cut1'});
  await finishWork(h, 'finB1', 'cut1');
  const productionB = await h.query('cut1', 'orders/oB/production');
  assert.equal(productionB.garments[0].groupSegment.segmentState, 'done');
  assert.deepEqual(productionB.unfinishedTickets, []);

  // 下一组 vn 始终保持 booked、资源时段未被改动
  const vn = await appointmentStatus(h, 'oN', 'vn');
  assert.equal(vn.status, 'booked');
  assert.equal(vn.starts, NEXT_START);
  assert.equal(vn.ends, NEXT_END);
});

test('场景三：成员可独立取消预约，组只重排依赖环节；改期继续守住无障碍与后续预约', async t => {
  const h = await harness();
  t.after(h.cleanup);
  await setupShop(h);
  await bookInitialVisits(h);
  await h.command('desk1', 'group-create', groupBody());

  // 乙独立取消自己的预约（取消权属于个人，不影响甲的环节与整个组）
  h.advance(JOINT_START + 100);
  const cancelledB = await h.command('desk1', 'visit-close',
    {id: 'vb', revision: 1, outcome: 'cancelled', reason: '乙本人临时取消'});
  assert.equal(cancelledB.state, 'cancelled');
  let view = await groupView(h);
  assert.equal(view.group.state, 'planned');
  assert.equal(view.members.find((m: any) => m.id === 'yi').visitState, 'cancelled');
  assert.equal(view.segments.find((s: any) => s.id === 'seg-top').state, 'planned');

  // 普通房不满足无障碍：即使要先接待甲也不能丢掉无障碍要求
  const noAccess = await h.command('desk1', 'group-move', {
    id: 'g1', revision: 1, segment: 'seg-joint', bay: 'r2', person: 'fit1',
    starts: S + 4600, ends: S + 6400, reason: '换到普通房',
  }, 'group-invalid');
  assert.match(noAccess.message, /access/);

  // 与后续已确认的下一组冲突的改期同样被拒
  const crowded = await h.command('desk1', 'group-move', {
    id: 'g1', revision: 1, segment: 'seg-joint', bay: 'r1', person: 'fit1',
    starts: NEXT_START, ends: NEXT_END, reason: '挤占下一组',
  }, 'group-invalid');
  assert.match(crowded.message, /bay-conflict/);
  assert.match(crowded.message, /person-conflict/);

  // 改到下一组结束后的无障碍房空档：成功，且只动共同环节
  const moved = await h.command('desk1', 'group-move', {
    id: 'g1', revision: 1, segment: 'seg-joint', bay: 'r1', person: 'fit1',
    starts: NEXT_END + 300, ends: NEXT_END + 2100, reason: '下一组之后的空档',
  });
  assert.equal(moved.group.revision, 2);
  assert.equal(moved.segment.starts, NEXT_END + 300);
  assert.equal(moved.segment.accessible, true);
  view = await groupView(h);
  const top = view.segments.find((s: any) => s.id === 'seg-top');
  assert.equal(top.bay, 'r2');
  assert.equal(top.starts, SOLO_START);
  assert.equal(top.ends, SOLO_END);
  assert.equal(top.moves.length, 0);
  const joint = view.segments.find((s: any) => s.id === 'seg-joint');
  assert.equal(joint.bay, 'r1');
  assert.equal(joint.starts, NEXT_END + 300);
  assert.equal(joint.moves.length, 1);

  // 后续已确认预约 vn 仍在原时段、原状态
  const vn = await appointmentStatus(h, 'oN', 'vn');
  assert.equal(vn.status, 'booked');
  assert.equal(vn.starts, NEXT_START);
  assert.equal(vn.ends, NEXT_END);

  // 门店营业清单仍能看到下一组订单 oN
  const desk = await h.query('desk1', 'desk/bund?until=' + (S + 60000));
  assert.ok(desk.items.some((x: any) => x.id === 'oN'));
});

test('场景四：建组编号、岗位、修订与办结证据等边界核对成立', async t => {
  const h = await harness();
  t.after(h.cleanup);
  await setupShop(h);
  await bookInitialVisits(h);
  await h.command('desk1', 'group-create', groupBody());

  // 重复组编号拒绝，且不落任何半条数据
  await h.command('desk1', 'group-create', groupBody(), 'duplicate');

  // 收银员不能建组
  await h.command('cash1', 'group-create', groupBody(), 'role');

  // 组修订过期拒绝
  await h.command('desk1', 'group-move', {
    id: 'g1', revision: 99, segment: 'seg-joint', bay: 'r1', person: 'fit1',
    starts: NEXT_START, ends: NEXT_END, reason: '陈旧修订',
  }, 'group-stale');

  // 没有真实试身证据不能办结环节
  await h.command('fit1', 'group-segment-finish',
    {id: 'g1', revision: 1, segment: 'seg-top'}, 'segment-evidence');

  // 成员预约仍在 booked 时不能走迟来加入，应先到店或取消/记未到
  await h.command('desk1', 'group-join', {
    id: 'g1', revision: 1, member: 'yi', segment: 'seg-joint', visit: 'vb2',
    bay: 'r3', person: 'fit1', starts: S + 9000, ends: S + 10800, reason: '不应放行',
  }, 'group-join-state');

  // 组列表与单组视图可读
  const list = await h.query('desk1', 'groups?location=bund');
  assert.ok(Array.isArray(list) && list.some((g: any) => g.id === 'g1'));
  const missing = await h.call('/v1/groups/no-such', 'desk1');
  assert.equal(missing.http, 404);
  assert.equal(missing.data.error, 'unknown');

  // 无身份访问被拒
  const anon = await h.call('/v1/groups/g1', null);
  assert.equal(anon.http, 401);
});
