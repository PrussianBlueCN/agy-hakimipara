import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyPlanTimeline, DEFAULT_PLAN_AGE_DAYS, isPlanClosed } from '../src/memory/plan-timeline.js';

function expectPhase(phase, cases) {
  for (const text of cases) {
    assert.deepEqual(classifyPlanTimeline(text), {
      phase, followUpAfterDays: phase === 'future_plan' ? 7 : 0,
    }, text);
  }
}

test('具体安排与备考保留为未来计划，单独的兴趣和普通名词不触发', () => {
  assert.equal(DEFAULT_PLAN_AGE_DAYS, 7);
  expectPhase('future_plan', [
    '下个月准备去杭州旅行', '最近准备考研冲刺', '主人计划年底参加考研',
    '群友打算下个月去川西自驾旅行', '我下周去面试', '小齐准备搬家',
    '决定换工作', '我正在备考', '已经报名了下月的马拉松', '我下周要去杭州了',
    '我准备搬家了', '准备换工作了', '我即将搬家了', '我计划下个月入职',
  ]);
  expectPhase('present', [
    '', '我很喜欢旅行', '爱好是学习外语', '考研资料', '面试经验', '我在减脂',
    '旅行计划表挺漂亮', '我准备好了', '对下个月的天气感兴趣', '杭州旅行怎么玩',
  ]);
});

test('过去的经历和明确结束的计划不会因为旅行、考研等词被重新激活', () => {
  expectPhase('past', [
    '以前在上海住过两年', '去年去杭州旅行过', '去年打算去杭州旅行',
    '之前计划准备考研', '杭州旅行已经结束了', '我从杭州旅行回来了',
    '昨天原本打算去杭州', '上个月准备考研', '昨天准备考研',
    '我已经搬家了', '我刚考完研', '上次面试通过了', '去年已经毕业',
  ]);
});

test('已完成、刚回来、已取消和明确放弃都终止旧计划', () => {
  for (const text of [
    '杭州旅行已经结束了', '我的旅行计划完成了', '我刚从杭州旅行回来，结束了',
    '刚从杭州回来', '刚从杭州旅行回来', '杭州那趟去完了', '杭州之行取消了',
    '我取消了杭州旅行', '已经取消杭州旅行',
    '我放弃考研了', '不再打算去杭州旅行了', '杭州旅行不去了', '我决定不去了',
    '搬家计划泡汤了', '杭州的面试没通过', '我考研上岸了', '我已经换工作了',
    '取消了下个月的杭州旅行', '下周的杭州之旅取消了', '我取消杭州旅行了',
    '我决定放弃下个月的杭州旅行', '我已经去过杭州了', '杭州我没法再去了',
    '杭州旅行结束了，下次再说', '我已在上周完成本次杭州旅行',
    '我刚面试完', '我刚从杭州旅行回来呀', '杭州旅行暂时搁置了',
    '杭州旅行计划已经搁置', '我不打算去杭州', '我不准备去杭州',
    '杭州旅行上周末已经结束了', '我没去成杭州旅行', '后来没去杭州旅行',
    '杭州旅行计划我没去成', '杭州旅行就算了吧', '杭州旅行早就去了', '我从杭州回来一个月了',
  ]) {
    assert.equal(isPlanClosed(text), true, text);
    assert.notEqual(classifyPlanTimeline(text).phase, 'future_plan', text);
  }
});

test('问句、假设、将来的结果及否定完成，均不作已结案证据', () => {
  for (const text of [
    '杭州旅行结束了吗？', '你从杭州回来了吗', '杭州旅行是不是取消了', '我该不该放弃考研',
    '要不要取消杭州旅行？', '如果取消了杭州旅行怎么办', '等我从杭州回来再聊',
    '下周我就从杭州回来了', '杭州旅行还没结束', '我的行程并未取消', '我没有放弃考研',
    '我并不是不去了', '我差点就放弃了', '旅行快结束了', '明天才考完', '准备工作已完成',
    '今年会放弃杭州的旅行么', '行程取消了么', '旅行就要结束了', '准备下个星期换工作',
    '我打算放弃这趟杭州旅行', '我还没有正式放弃', '下个月准备毕业', '准备明年去杭州旅行了',
    '我还没从杭州回来', '我还没有从杭州旅行回来', '我还没面试完', '我准备换工作了',
    '我准备搬家了', '我快要搬家了', '杭州旅行的取消政策能帮我查查', '订酒店的取消条件',
    '我暂时没法结束杭州旅行', '没有取消杭州旅行', '我不想放弃考试',
    '杭州旅行取消不了', '我还没去杭州旅行', '我还没去成杭州旅行',
  ]) assert.equal(isPlanClosed(text), false, text);
  for (const text of ['你计划去杭州旅行吗？', '我要不要去杭州旅行', '我没有去杭州旅行的计划', '不准备考研']) {
    assert.notEqual(classifyPlanTimeline(text).phase, 'future_plan', text);
  }
});

test('重新提出的明确计划可回访，后来取消的计划不能再回访', () => {
  expectPhase('future_plan', [
    '去年去过杭州，今年又打算去杭州旅行', '考研失败过，不过现在准备重新考研',
    '杭州之行取消了，但明年准备再去杭州', '去年去过杭州明年打算再去',
  ]);
  assert.equal(isPlanClosed('杭州之行取消了，但明年准备再去杭州'), false);
  for (const text of ['本来准备去杭州旅行，不过已经取消了', '原来计划考研，现在不考了',
    '计划去杭州旅行，后来没去', '打算去杭州旅行，却没去成']) {
    assert.equal(isPlanClosed(text), true, text);
    assert.notEqual(classifyPlanTimeline(text).phase, 'future_plan', text);
  }
});

test('原话可否决错误的归纳，不能把普通兴趣升级成计划', () => {
  for (const [body, quote] of [
    ['打算去杭州旅行', '我上个月想去杭州，后来取消了'],
    ['下周准备搬家', '我刚搬完家'],
    ['杭州旅行已经结束', '下个月准备去杭州旅行'],
    ['喜欢杭州的天气', '我准备去杭州出差'],
  ]) assert.notEqual(classifyPlanTimeline(body, quote).phase, 'future_plan', body);
  assert.equal(classifyPlanTimeline('打算去杭州旅行', '我还没去杭州呢').phase, 'future_plan');
});
