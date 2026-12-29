import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesPlanTopic } from '../src/memory/plan-topic.js';

const trip = '下个月准备去杭州旅行';
function expectMatches(plan, expected, messages) {
  for (const message of messages) {
    assert.equal(matchesPlanTopic(plan, message), expected, JSON.stringify([plan, message]));
  }
}

test('旅行要在同个话题里重提目的地和出游，允许明确的近义说法', () => {
  expectMatches(trip, true, ['杭州旅行怎么玩', '杭州的行程排满了', '聊聊杭州旅游', '杭州之行要订酒店了']);
  expectMatches('群友打算下个月去川西自驾旅行', true, ['我的川西旅行要带什么？']);
  expectMatches('我准备去三亚旅行', true, ['三亚行程怎么安排']);
  expectMatches('我准备去阿尔卑斯山旅行', true, ['阿尔卑斯山旅行要带什么']);
  expectMatches('下个月去上海迪士尼旅行', false, ['香港迪士尼旅行攻略']);
});

test('严格话题匹配仍排除仅有目的地、旅行泛词、拼接和旅行社，群内联想走单独判断', () => {
  expectMatches(trip, false, [
    '北京旅行怎么玩', '杭州天气怎么样', '好累想出去旅行', '杭州旅行社招聘',
    '杭州旅游局发布公告', '杭州旅行箱厂家', '杭州天气，最近准备北京旅行',
    '杭州人去北京旅行', '杭州和北京哪个更适合工作', '杭州行程码还能查吗',
    '杭州旅行者号展览', '杭州旅游业招聘',
  ]);
  expectMatches('小明下周准备去旅行', false, ['小明旅行怎么样']);
});

test('旧地点与新计划混写时跳过，明确切换话题后只看正在聊的部分', () => {
  expectMatches('去年去杭州旅行过，今年准备去北京旅行', false, ['杭州旅行怎么玩', '北京行程怎么样']);
  expectMatches('去年去杭州旅行过，今年准备去北京', false, ['杭州旅行怎么玩']);
  expectMatches('我准备下周去北京，去年去杭州旅行过', false, ['杭州行程怎么样']);
  expectMatches(trip, false, [
    '不聊杭州旅行了，说说北京旅行', '杭州旅行先不说，改聊考研',
    '改天再说杭州旅行，换个话题', '杭州旅行和北京旅行哪个便宜',
    '杭州旅行的话题先打住，想去看球',
  ]);
  expectMatches('下个月准备去北京旅行', true, ['不聊杭州旅行了，说说北京旅行']);
  expectMatches('准备参加考研', false, ['不聊考研了，说说工作']);
});

test('省略旅行名词的出行计划也要有本轮出行线索', () => {
  expectMatches('下周去杭州', true, ['杭州行程怎么规划', '去杭州玩几天好', '我要去杭州', '杭州怎么玩']);
  expectMatches('下周去杭州', false, ['杭州天气', '北京旅行', '杭州旅行社招聘']);
});

test('考研等具体主题需要明确重提，复习、同一角色或计算机泛词不够', () => {
  const exam = '主人准备年底参加计算机考研';
  expectMatches(exam, true, ['最近考研复习好累呀', '考研要复习哪些科目？']);
  expectMatches(exam, false, ['今天复习得有点头大', '主人准备年底参加大赛', '计算机维修', '复习高考英语']);
  expectMatches('小明下周准备搬家', true, ['搬家的事情']);
  expectMatches('小明下周准备搬家', false, ['小明下周准备去吃饭', '下周准备好了没']);
});

test('同题的结案话语仍然可以供调用方核对', () => {
  expectMatches(trip, true, ['我刚从杭州旅行回来，结束了', '杭州行程取消了', '我刚从杭州回来']);
  expectMatches(trip, true, ['我不去杭州了', '杭州不去了', '已经取消去杭州了']);
  expectMatches(trip, true, ['我已经去过杭州了', '我已经去完杭州了', '杭州我去过了']);
  expectMatches(trip, false, ['我不去北京了，杭州天气不错', '我不去杭州工作了']);
  expectMatches('我准备考研', true, ['我已经放弃考研']);
  expectMatches('小齐准备搬家', true, ['我昨天搬完家了']);
});

test('一般话题使用完整实词，不拿零散单字、时间和套话拼凑重合', () => {
  expectMatches('我下周计划买机械键盘', true, ['机械键盘用什么轴']);
  expectMatches('我下周计划买机械键盘', false, ['我下周计划买机械表', '喜欢玩键盘乐器吗', '准备做什么']);
  expectMatches('我打算明年学习 Rust', true, ['RUST 入门书推荐']);
  expectMatches('我打算明年学习 Rust', false, ['明年学习 rustfmt', '你还在学习吗']);
  expectMatches('主人下个月准备参加活动', false, ['主人下个月也参加活动吗']);
  expectMatches('我准备周五下午参加活动', false, ['周五下午还有别的安排']);
  expectMatches('计划明天晚上参加活动', false, ['明天晚上看电影好吗']);
});

test('空值、对象或只包含噪声的输入不能用于匹配', () => {
  for (const value of [null, undefined, {}, [trip], 123, '', '   ', '哈哈', '……', '2026']) {
    assert.equal(matchesPlanTopic(trip, value), false);
    assert.equal(matchesPlanTopic(value, trip), false);
  }
});
