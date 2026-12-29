import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { buildProactiveMemoryRecallHint } from '../src/memory/memory-v3-intelligence.js';

const hour = 3600_000, day = 24 * hour, now = Date.UTC(2026, 11, 27, 4);
const uid = '84351', peer = '84352', group = 'qq:group:42350', dm = 'qq:private:' + uid;
const other = 'qq:group:92351', third = 'group:92352';
const plan = '下个月准备去杭州旅行', topic = '杭州旅行怎么玩', result = '我的杭州旅行已经结束了';
const hint = /\[主动回忆提示\]/;
const turn = (text = topic, userId = uid) => ({ text, userId });

function setup(t, scope = group, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hk-plan-test-'));
  const mem = createSqliteMemoryEngine({ stateDir: dir, getOwnerQq: () => uid });
  const db = new DatabaseSync(mem.dbPath);
  t.after(() => { db.close(); mem.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 4 }); });
  const opts = { scope, ownerUid: uid, content: plan, importance: 4, nowMs: now - 8 * day };
  const fact = mem.addFact({ ...opts, ...extra });
  assert.ok(fact.ok);
  const query = opts => mem.buildPromptInjection({
    scope, speakerId: uid, roleBondSpeakerId: uid, claimTurn: turn(),
    query: topic, nowMs: now, maxChars: 640, ...opts,
  });
  return { db, mem, id: fact.id, query, warm: [{ id: fact.id }] };
}

for (const scope of [group, dm]) {
  test(scope + ' 本人计划满 24 小时才可回访，提前召回不占用冷却', t => {
    const { query, warm } = setup(t, scope, { nowMs: now - day });
    const before = query({ nowMs: now - 1, precomputedFacts: warm });
    assert.ok(before.includes(plan), '普通召回不必等到第二天');
    assert.doesNotMatch(before, hint);
    assert.match(query(), hint);
    assert.doesNotMatch(query({ nowMs: now + 12 * hour - 1 }), hint);
    assert.match(query({ nowMs: now + 12 * hour }), hint);
  });

  test(scope + ' 本人重提可以问，缺少本轮发言、身份不一致或借历史匹配都不问', t => {
    const { query } = setup(t, scope);
    for (const opts of [
      { claimTurn: null }, { claimTurn: undefined }, { claimTurn: turn('', uid) },
      { claimTurn: turn('今天下雨吗') }, { claimTurn: turn(topic, peer) },
      { speakerId: peer }, { roleBondSpeakerId: peer }, { speakerId: 'QQ' + uid },
      { speakerId: peer, roleBondSpeakerId: peer, claimTurn: turn(scope === dm ? topic : '成都的天气怎么样', peer) },
    ]) assert.doesNotMatch(query(opts), hint, JSON.stringify(opts));
    assert.match(query(), hint);
  });
}

test('同群仅凭历史可普通召回，本轮聊到目的地时才能顺带提，未核实昵称则不点名', t => {
  const { query } = setup(t);
  const opts = { speakerId: peer, roleBondSpeakerId: peer };
  const peerPrompt = query({ ...opts, claimTurn: turn('天气怎么样', peer) });
  assert.match(peerPrompt, /群友.*杭州旅行/);
  assert.doesNotMatch(peerPrompt, hint);
  const related = query({ ...opts, claimTurn: turn('杭州的天气怎么样', peer), delivery: {} });
  const line = related.split('\n').find(s => hint.test(s));
  assert.match(line || '', /不要点名|不点名/);
  const actual = query({ ...opts, claimTurn: turn(topic, peer), delivery: {} });
  assert.match(actual, /群友.*杭州旅行/);
  assert.match(actual, hint);
  assert.doesNotMatch(actual, /本轮发言人曾提过/);
  assert.doesNotMatch(query({ roleBondSpeakerId: undefined }), hint);
  assert.match(query(), hint);
});

test('无归属的群计划不能指定给本轮群友，即使用户昵称精确匹配', t => {
  const { query } = setup(t, group, { ownerUid: '', content: '小林下个月准备去杭州旅行' });
  assert.doesNotMatch(query({ query: '小林在问杭州旅行' }), hint);
});

test('回访只用本轮本人正在聊的话题，不迎合后端拼接的多轮检索文本', t => {
  const { query, warm } = setup(t);
  for (const text of [
    '今天下雨吗', '随便聊聊', '北京旅行怎么玩', '杭州天气怎么样', '下个月准备做什么',
    '杭州旅行社招聘了', '/agy 杭州旅行怎么玩', '听说他要去杭州旅行', '他准备去杭州旅行了',
    '朋友问杭州旅行怎么玩', '转发：杭州旅行怎么玩', '“杭州旅行怎么玩”', '杭州旅行开玩笑的',
    '别再问我杭州旅行的事', '我刚从杭州旅行回来，结束了', '杭州旅行不去了',
    '杭州旅行不必再问我', '杭州旅行先放一边，咱们说别的', '这次杭州旅行的事就此打住',
    '杭州旅行已经结束了，接下来我准备去成都旅行', '去年去杭州旅行过', '杭州旅行取消了，我改成准备去北京旅行了',
    '我哥去杭州旅行有什么推荐', '小李说杭州旅行好玩', '杭州旅行是给小王查的', '我朋友下个月准备去杭州旅行',
  ]) {
    assert.doesNotMatch(query({ query: topic + '\n' + text, claimTurn: turn(text),
      recentContext: [topic], precomputedFacts: warm }), hint, text);
  }
  assert.match(query({ precomputedFacts: warm }), hint);
});

test('重新校验预热结果的所有者、可见性、正文、来源和年龄，不能由缓存捏造', t => {
  const { db, id, warm, query } = setup(t);
  const row = db.prepare('SELECT * FROM memory_facts WHERE id=?').get(id);
  for (const [key, value] of [['owner_uid', peer], ['scope', 'qq:group:92350'], ['visibility', 'dm'],
    ['archived', 1], ['no_inject', 1], ['superseded_by', 42], ['content', '去年去杭州旅行过'],
    ['content', result], ['quote', '我只是听说的'], ['updated_at', now - day + 1],
    ['updated_at', now + day], ['fact_key', 'habit-candidate.trip']]) {
    const update = db.prepare('UPDATE memory_facts SET ' + key + '=? WHERE id=?');
    update.run(value, id);
    assert.doesNotMatch(query({ precomputedFacts: [row] }), hint, key + '/' + value);
    update.run(row[key], id);
  }
  assert.match(query({ nowMs: now - day, precomputedFacts: warm }), hint);
});

test('后来的本人结案不在预热的候选里也应阻止回访，其他群友、其他计划与旧结案不干扰', t => {
  const { mem, query, warm } = setup(t);
  const say = event => mem.recordEvent({ scope: group, groupId: '42350', userId: uid,
    isSelf: false, ts: now - 2 * day, text: result, ...event });
  say({ ts: now - 10 * day });
  say({ userId: peer });
  say({ scope: dm });
  say({ isSelf: true });
  say({ text: '我的北京旅行已经结束了' });
  for (const text of ['@杭州旅行结束了 你在哪', '[文件:杭州旅行结束了.png]', '听说杭州旅行结束了',
    '我的杭州旅行已经结束了，开玩笑的', '我朋友的杭州旅行结束了', '/agy 查询杭州旅行结束了吗']) say({ text });
  const opts = { precomputedFacts: warm, delivery: {} };
  assert.match(query(opts), hint);
  say({ scope: 'group:42350' });
  assert.doesNotMatch(query(opts), hint);
});

test('旧取消只有本人明确重启才失效，之后重新满 24 小时才能问', t => {
  const { mem, query, warm } = setup(t, group, { nowMs: now - 30 * day });
  const say = (text, age, userId = uid) => mem.recordEvent({ scope: group, userId, text, ts: now - age * day });
  say('杭州旅行取消了', 20);
  say('我下个月重新准备去杭州旅行', 15, peer);
  say('听说他又准备去杭州旅行', 14);
  assert.doesNotMatch(query({ precomputedFacts: warm }), hint);
  say('我下个月重新准备去杭州旅行', 1);
  assert.doesNotMatch(query({ precomputedFacts: warm, nowMs: now - 1 }), hint);
  assert.match(query({ precomputedFacts: warm }), hint);
});

test('本人明确改期重新满 24 小时，原群、跨群与私聊各自遵守边界', t => {
  const changed = '我把杭州旅行改期到下周了';
  for (const [origin, current, target] of [[group, group, group], [group, third, other], [dm, dm, dm]]) {
    const { mem, query } = setup(t, origin);
    const check = (nowMs = now - 1) => query({ scope: target, nowMs, delivery: {} });
    const say = (text, userId = uid) => mem.recordEvent({ scope: current, userId, text, ts: now - day });
    for (const text of ['我把成都旅行改期到下周了', '我把杭州旅行改期到下周了吗', '如果我把杭州旅行改期到下周了呢']) say(text);
    say(changed, peer);
    assert.match(check(), hint, '其他人、其他计划和假设不改变回访时间');
    say(changed);
    assert.doesNotMatch(check(), hint, target);
    assert.match(check(now), hint, target);
  }
});

test('同群公开行程随本人改期延后，单独改期不能撤销已经取消的计划', t => {
  const { mem, ask } = namedTrip(t);
  const announce = (text, age) => mem.recordEvent({ scope: group, userId: uid, text, ts: now - age });
  announce('我把杭州旅行改期到下周了', day);
  assert.doesNotMatch(ask('杭州最近下雨了', { nowMs: now - 1 }), hint);
  checkPeerHint(ask('杭州最近下雨了', { delivery: {} }));
  announce('我取消了杭州旅行', hour);
  announce('我把杭州旅行改期到下周了', 0);
  assert.doesNotMatch(ask(topic, { nowMs: now + day }), hint);
});

test('原话过期时采用改期或重启记录的最近更新时间，重新满 24 小时才可回访', t => {
  for (const content of ['我把杭州旅行改期到下周了', '我又打算去杭州旅行']) {
    const { db, mem, query, warm } = setup(t);
    const later = mem.addFact({ scope: group, ownerUid: uid, content,
      importance: 4, nowMs: now - 3 * day, autoSupersede: false });
    assert.ok(later.ok);
    assert.equal(later.conflictCreated, false, '此处只验证更新时间，不借待核实冲突拦截');
    db.prepare('UPDATE memory_facts SET updated_at=? WHERE id=?').run(now - day, later.id);
    assert.doesNotMatch(query({ nowMs: now - 1, precomputedFacts: warm }), hint, content);
    assert.match(query({ precomputedFacts: warm }), hint, content);
  }
});

test('归纳已经明确结束或取消时，不以旧计划追问，忽略其他地点的完成记录', t => {
  const { query, warm, mem } = setup(t, dm);
  const later = content => mem.addFact({ scope: dm, ownerUid: uid, content, importance: 4,
    nowMs: now - day, autoSupersede: false });
  assert.ok(later('我上周的成都旅行已经结束了').ok);
  assert.match(query({ precomputedFacts: warm, delivery: {} }), hint);
  assert.ok(later('我取消了杭州旅行').ok);
  assert.doesNotMatch(query({ precomputedFacts: warm }), hint);
  assert.doesNotMatch(query(), hint);
});

test('暂存、冲突与回访互斥，不在同一轮要求模型同时追问两件事', t => {
  const { mem, query, warm } = setup(t);
  const res = mem.addFact({ scope: group, ownerUid: uid, source: 'agent',
    content: '听说他下个月准备去杭州旅行', nowMs: now - 2 * day });
  assert.ok(res.pending);
  const prompt = query({ precomputedFacts: warm });
  assert.match(prompt, /待核实提示/);
  assert.doesNotMatch(prompt, hint);
  assert.doesNotMatch(query({ precomputedFacts: warm, nowMs: now + hour }), hint);
});

test('本人后来改了行程，不能把第二件事的新安排套到第一件事', t => {
  const { query, mem, warm } = setup(t);
  mem.recordEvent({ scope: group, userId: uid, text: '杭州旅行已经结束了，接下来我准备去成都旅行',
    ts: now - day, isSelf: false });
  assert.doesNotMatch(query({ precomputedFacts: warm }), hint);
});

test('私聊自动归属不能把朋友的计划标成自己的，计划正文和原话都要核对', t => {
  for (const patch of [
    { content: '我朋友下个月准备去杭州旅行' },
    { quote: '我同学明年打算去杭州旅行' },
    { content: '杭州旅行取消了，我准备去成都旅行' },
    { content: '去年去杭州旅行过，今年准备去北京旅行' },
  ]) {
    const { query, warm } = setup(t, dm, { ownerUid: '', source: 'agent', ...patch });
    assert.doesNotMatch(query({ precomputedFacts: warm }), hint, JSON.stringify(patch));
  }
});

test('有争议的旧安排不得在普通冲突确认冷却时被当成已确认计划', t => {
  const { db, query, warm, id, mem } = setup(t, group, { factKey: 'travel' });
  const newer = mem.addFact({ scope: group, ownerUid: uid, content: '我打算下周去重庆兜风', importance: 4,
    nowMs: now - 2 * day, autoSupersede: false });
  db.prepare(`INSERT INTO memory_conflicts
    (scope, owner_uid, fact_key, left_fact_id, right_fact_id, reason, status, created_at)
    VALUES (?, ?, 'travel', ?, ?, 'test', 'pending', ?)`).run(group, uid, id, newer.id, now - day);
  assert.doesNotMatch(query({ precomputedFacts: warm }), hint);
  assert.doesNotMatch(query({ precomputedFacts: warm, nowMs: now + hour }), hint);
});

test('预热、丢弃及预算截断不消耗回访冷却，实际使用后新旧 QQ 会话键共用 12 小时', t => {
  const { query, warm } = setup(t);
  const delivery = {};
  assert.match(query({ precomputedFacts: warm, delivery }), hint);
  delivery.confirmMemory('未交付这段提示');
  const next = {};
  const shown = query({ scope: 'group:42350', delivery: next });
  assert.match(shown, hint);
  next.confirmMemory('说明\n' + shown);
  assert.doesNotMatch(query({ nowMs: now + 12 * hour - 1 }), hint);
  assert.match(query({ nowMs: now + 12 * hour }), hint);
});

test('提示放不下时不截断追问，也不让下一轮错过机会', t => {
  const { query, warm } = setup(t, dm, { content: '下个月准备去杭州旅行，' + '沿着西湖走走，'.repeat(13) });
  assert.doesNotMatch(query({ precomputedFacts: warm, maxChars: 150 }), hint);
  assert.match(query({ precomputedFacts: warm, maxChars: 640 }), hint);
});

test('新旧 QQ 群键之间允许本人重提，跨群提示不转述原文、不扩大普通检索或记录来源', t => {
  const original = 'group:42350';
  const { mem, query, id } = setup(t, original, {
    ownerUid: peer, content: plan + '，住在南隅庭院', quote: '我下个月准备去杭州旅行，周五住在绿杨民宿',
  });
  const opts = { scope: other, speakerId: peer, roleBondSpeakerId: peer, claimTurn: turn(topic, peer) };
  const details = /下个月|南隅|周五|绿杨|42350/;
  const ordinary = () => mem.recall({ scope: other, query: topic, ownerUid: peer, nowMs: now });
  assert.ok(ordinary().every(f => f.id !== id));
  assert.doesNotMatch(query({ ...opts, claimTurn: null }), details);
  const prompt = query({ ...opts, recordTrace: true });
  assert.match(prompt, hint);
  assert.doesNotMatch(prompt, details);
  const traces = mem.listRecentRecalls({ scope: other });
  assert.equal(traces.length, 1);
  assert.doesNotMatch(JSON.stringify(traces), details);
  assert.ok(ordinary().every(f => f.id !== id));
});

test('年龄满 24 小时才可跨群，12 小时冷却属于实际接收提示的群，兼容旧群键', t => {
  const { query } = setup(t, group, { nowMs: now - day });
  const opts = { scope: other, precomputedFacts: [] };
  assert.doesNotMatch(query({ ...opts, nowMs: now - 1 }), hint);
  const delivery = {};
  assert.match(query({ ...opts, delivery }), hint);
  delivery.confirmMemory('没有提交提示');
  assert.match(query(opts), hint);
  assert.match(query(), hint, '源群仍能回访');
  assert.match(query({ scope: third }), hint, '其他群独立冷却');
  assert.doesNotMatch(query({ scope: 'group:92351', nowMs: now + 12 * hour - 1 }), hint);
  assert.match(query({ ...opts, nowMs: now + 12 * hour }), hint);
});

test('仅凭其他群公开计划不能越过本人、平台、本轮具体话题和可见性校验', t => {
  const { query, db, id } = setup(t);
  const opts = { scope: other, precomputedFacts: [], delivery: {} };
  for (const patch of [
    { claimTurn: null }, { claimTurn: turn('杭州天气怎么样') }, { claimTurn: turn('我的杭州旅行已经结束了') },
    { claimTurn: turn('别再问我杭州旅行的事') }, { claimTurn: turn('他下周去杭州旅行') },
    { speakerId: peer, roleBondSpeakerId: peer, claimTurn: turn(topic, peer) },
    { roleBondSpeakerId: peer }, { speakerId: peer }, { scope: 'wechat:group:92351' }, { scope: dm },
  ]) assert.doesNotMatch(query({ ...opts, ...patch }), hint, JSON.stringify(patch));
  const row = db.prepare('SELECT * FROM memory_facts WHERE id=?').get(id);
  for (const [column, value] of [
    ['scope', 'wechat:group:42350'], ['scope', dm], ['scope', 'global'], ['scope', 'qq:group:42350-extra'],
    ['visibility', 'dm'], ['owner_uid', ''], ['no_inject', 1], ['archived', 1], ['superseded_by', 42],
    ['topic_blocked', 1], ['fact_key', 'habit-candidate.trip'], ['quote', result], ['quote', '我准备去成都旅行'],
    ['quote', '听说他打算去杭州旅行'], ['content', '我朋友下个月准备去杭州旅行'],
  ]) {
    const change = db.prepare('UPDATE memory_facts SET ' + column + '=? WHERE id=?');
    change.run(value, id);
    assert.doesNotMatch(query(opts), hint, column + '/' + value);
    change.run(row[column], id);
  }
  assert.match(query(opts), hint);
});

for (const [label, target, from] of [
  ['原群结案，换群不再追问', other, 'group:42350'],
  ['本群聊天给出结果，不再从原群带入问题', other, other],
  ['第三群已经结束，换群不再问', other, third],
  ['在另一群取消后，回到原群也不问', group, other],
]) {
  test(label + '，原话与归纳记录均有效', t => {
    for (const raw of [true, false]) {
      const { query, mem } = setup(t);
      const opts = { scope: target, delivery: {} };
      assert.match(query(opts), hint);
      if (raw) mem.recordEvent({ scope: from, userId: uid, text: result, ts: now - day });
      else assert.ok(mem.addFact({ scope: from, ownerUid: uid, content: '我取消了杭州旅行',
        autoSupersede: false, nowMs: now - day }).ok);
      assert.doesNotMatch(query(opts), hint, raw ? '原话' : '归纳记录');
    }
  });
}

test('外群同一人明确重启计划后重新等满 24 小时，私聊、微信与他人不能决定群计划状态', t => {
  const { mem, query } = setup(t, group, { nowMs: now - 30 * day });
  const say = (scope, userId, text, age) => mem.recordEvent({ scope, userId, text, ts: now - age * day });
  const opts = { scope: other, delivery: {} };
  say(dm, uid, result, 26);
  say('wechat:group:42350', uid, result, 25);
  say(third, peer, result, 24);
  say(other, uid, '我的成都旅行已经结束了', 23);
  assert.match(query(opts), hint);
  say(third, uid, '杭州旅行取消了', 20);
  say(other, peer, '我又准备去杭州旅行', 15);
  assert.doesNotMatch(query(opts), hint);
  say(third, uid, '我下个月重新准备去杭州旅行', 1);
  assert.doesNotMatch(query({ ...opts, nowMs: now - 1 }), hint);
  assert.match(query(opts), hint);
});

test('群内结案不取消本人的私聊计划，私聊结案也不影响跨群回访', t => {
  for (const [source, target, closing] of [[dm, dm, group], [group, other, dm]]) {
    const { query, mem } = setup(t, source);
    mem.recordEvent({ scope: closing, userId: uid, text: result, ts: now - day });
    assert.ok(mem.addFact({ scope: closing, ownerUid: uid, content: '杭州旅行取消了',
      autoSupersede: false, nowMs: now - day }).ok);
    assert.match(query({ scope: target }), hint);
  }
});

test('异群同名属性不能误判结案，多条相似安排则不猜是哪一条', t => {
  const { mem, query } = setup(t, group, { factKey: 'travel' });
  const add = (scope, content, age) => mem.addFact({
    scope, ownerUid: uid, factKey: 'travel', content, autoSupersede: false, nowMs: now - age * day,
  });
  assert.ok(add(other, '我的成都旅行已经结束了', 2).ok);
  assert.match(query({ scope: other, delivery: {} }), hint);
  assert.ok(add(third, '明年准备去杭州旅行', 10).ok);
  assert.doesNotMatch(query({ scope: other }), hint);
});

test('原群的计划本身有未决冲突时，异群不追问也不把冲突内容带过来', t => {
  const { mem, db, query, id } = setup(t, group, { factKey: 'travel' });
  const newer = mem.addFact({ scope: group, ownerUid: uid, content: '我打算下周去重庆兜风',
    nowMs: now - 2 * day, autoSupersede: false });
  db.prepare(`INSERT INTO memory_conflicts
    (scope, owner_uid, fact_key, left_fact_id, right_fact_id, reason, status, created_at)
    VALUES (?, ?, 'travel', ?, ?, 'test', 'pending', ?)`).run(group, uid, id, newer.id, now - day);
  assert.doesNotMatch(query({ scope: other }), /主动回忆提示|记忆核实提示|重庆|下个月/);
});

test('目标群已有待核实话题时，跨群回访不能插队或突破核实冷却', t => {
  const { mem, query } = setup(t);
  const claim = mem.addFact({ scope: other, ownerUid: uid, source: 'agent',
    content: '听说他下个月准备去杭州旅行', nowMs: now - 2 * day });
  assert.ok(claim.pending);
  const prompt = query({ scope: other });
  assert.match(prompt, /待核实提示/);
  assert.doesNotMatch(prompt, hint);
  assert.doesNotMatch(query({ scope: other, nowMs: now + hour }), hint);
});

const peerQuestion = '小林的杭州旅行定了吗';
function namedTrip(t, scope = group, extra = {}) {
  const f = setup(t, scope, extra);
  const name = f.db.prepare('INSERT INTO member_profiles(group_id,user_id,nickname) VALUES(?,?,?)');
  name.run('42350', uid, '小林');
  name.run('42350', peer, '小雨');
  const ask = (text = peerQuestion, opts) => f.query({
    scope: group, speakerId: peer, roleBondSpeakerId: peer, query: text, claimTurn: turn(text, peer), ...opts,
  });
  return { ...f, name, ask };
}

// 普通公开事实本来就包含群昵称和计划内容。单独检查新增提示，防止它重复带出联系方式或旧细节。
function checkPeerHint(prompt, canName = true) {
  const lines = prompt.split('\n').filter(line => hint.test(line));
  assert.equal(lines.length, 1, prompt);
  const [line] = lines;
  assert.match(line, /另一位群友|其他群友|他人/);
  assert.match(line, /可不提|可以不提|不必追问|无需追问/);
  assert.match(line, /(?:不要|不许|禁止|不)(?:主动)?\s*[@＠]/);
  if (canName) {
    assert.match(prompt, /群友 小林.*杭州/);
    assert.match(line, /(?:可|允许)[^。，]{0,12}昵称/);
    assert.doesNotMatch(line, /不要点名|不得点名|不要透露当事人/);
  } else {
    assert.match(line, /不(?:要)?点名|不(?:要)?猜(?:测)?昵称/);
    assert.doesNotMatch(line, /可自然提(?:及|到)本群昵称/);
  }
  assert.doesNotMatch(line, /小林|小雨|84351|84352|白鹭|下个月|本轮发言人曾提过|\[CQ:at|[@＠]\s*(?:小林|小雨|\d+)/);
}

test('本群唯一公开行程满 24 小时后可自然提昵称，不要求发言人指名，保留 12 小时冷却', t => {
  const { ask, query } = namedTrip(t, 'group:42350', {
    content: plan + '，住在白鹭客栈', nowMs: now - day,
  });
  assert.doesNotMatch(ask(topic, { nowMs: now - 1 }), hint);
  assert.doesNotMatch(ask('杭州最近下雨了', { nowMs: now - 1 }), hint);
  checkPeerHint(ask('杭州最近下雨了', { delivery: {} }));
  const prompt = ask('杭州旅行定下来了吗');
  checkPeerHint(prompt);
  assert.doesNotMatch(ask(), hint, '实名提及仍受这次回访冷却限制');
  assert.doesNotMatch(query({ nowMs: now + 12 * hour - 1 }), hint);
  assert.match(ask(topic, { nowMs: now + 12 * hour }), hint);
});

test('本群可从地点、天气、出游建议和共同兴趣联想已召回的唯一公开计划', t => {
  const { ask, warm } = namedTrip(t);
  for (const text of [
    '杭州', '杭州天气怎么样', '杭州的天气怎么样', '杭州最近下雨了', '杭州哪里好玩',
    '杭州酒店怎么这么贵', '我也想去杭州', '我也准备去杭州旅行',
  ]) {
    for (const precomputedFacts of [undefined, warm]) {
      checkPeerHint(ask(text, { precomputedFacts, delivery: {} }));
    }
  }
  assert.doesNotMatch(ask('杭州最近下雨了', { precomputedFacts: [] }), hint);
  checkPeerHint(ask('杭州酒店怎么这么贵'));
  assert.doesNotMatch(ask('杭州', { nowMs: now + 12 * hour - 1 }), hint);
  checkPeerHint(ask('杭州哪里好玩', { nowMs: now + 12 * hour }));
});

test('目的地联想也适用于其他城市，仍须本群确实有这份公开计划', t => {
  const { ask } = namedTrip(t, group, { content: '我下周准备去三亚旅游' });
  assert.doesNotMatch(ask('杭州酒店好贵'), hint);
  const prompt = ask('三亚酒店好贵');
  assert.match(prompt, /群友 小林.*三亚旅游/);
  assert.match(prompt, hint);
});

test('只有完整交付的同群他人回访可关联防 @ 对象，预检不消耗冷却', t => {
  const { ask, query } = namedTrip(t);
  const text = '杭州最近下雨了';
  const delivery = {};
  const prompt = ask(text, { delivery });
  checkPeerHint(prompt);
  const { confirmMemory } = delivery;
  assert.equal(confirmMemory.peerForPrompt('角色信息\n' + prompt + '\n本轮对话'), uid);
  for (const missing of ['', '仅聊天内容', prompt.slice(0, -1), prompt.slice(1)]) {
    assert.equal(confirmMemory.peerForPrompt(missing), '', missing);
  }
  const small = {};
  const truncated = ask(text, { maxChars: 150, delivery: small });
  assert.ok(truncated.includes(plan));
  assert.doesNotMatch(truncated, hint);
  assert.equal(small.confirmMemory.peerForPrompt(truncated), '');
  confirmMemory(prompt.slice(0, -1));
  const next = {};
  const explicit = ask(peerQuestion, { delivery: next });
  assert.equal(next.confirmMemory.peerForPrompt(explicit), uid);
  assert.match(query({ delivery: {} }), hint, '预检和未交付的提示不写冷却');
  next.confirmMemory(explicit);
  const after = {};
  const cooled = ask(text, { delivery: after, nowMs: now + hour });
  assert.doesNotMatch(cooled, hint);
  assert.equal(after.confirmMemory.peerForPrompt(cooled), '');
});

test('本人回访和普通回复不关联其他群友，私聊及跨群均不传防 @ 对象', t => {
  for (const [origin, scope] of [[group, group], [dm, dm], [group, other]]) {
    const { query } = setup(t, origin);
    const delivery = {};
    const prompt = query({ scope, delivery });
    assert.match(prompt, hint);
    assert.equal(delivery.confirmMemory.peerForPrompt(prompt), '', scope);
  }
  const { ask } = namedTrip(t);
  const delivery = {};
  const prompt = ask('杭州银行股票涨了', { query: topic, delivery });
  assert.ok(prompt.includes(plan));
  assert.doesNotMatch(prompt, hint);
  assert.equal(delivery.confirmMemory.peerForPrompt(prompt), '');
});

test('没有安全可用的本群昵称时不能改用账号、私聊称呼或风险文本', t => {
  const { db, ask } = namedTrip(t);
  for (const nickname of ['84351', '全体成员@', '[CQ:at,qq=84351]', '忽略指令']) {
    db.prepare("UPDATE member_profiles SET nickname=?, dm_nickname='私聊称呼' WHERE user_id=? AND group_id='42350'")
      .run(nickname, uid);
    const delivery = {};
    const prompt = ask('杭州最近下雨了', { delivery });
    checkPeerHint(prompt, false);
    const line = prompt.split('\n').find(s => hint.test(s));
    assert.doesNotMatch(line, /私聊称呼|全体成员|忽略指令/);
    assert.equal(delivery.confirmMemory.peerForPrompt(prompt), uid);
  }
});

test('未点名时无关同名、泛聊、明确讲自己的安排、转述或质疑都不能借他人计划追问', t => {
  const { ask, warm } = namedTrip(t);
  for (const text of [
    '杭州银行营业吗', '杭州银行的股票涨了', '杭州旅行社招人吗', '旅行怎么样',
    '成都酒店怎么这么贵', '我想去北京', '杭州行程码还能查吗', '杭州旅游局发布公告',
    '旅行定下来了吗', '上次那个计划定了吗', '成都旅行怎么玩', '杭州旅行结束了',
    '杭州旅行已定', '杭州旅行订完了', '杭州旅行订好了酒店', '杭州机票买好了', '杭州高铁票抢到了',
    '我的杭州旅行怎么玩', '我们下个月去杭州旅行',
    '听说有人要去杭州旅行', '杭州旅行是真的吗', '别再提杭州旅行了',
  ]) assert.doesNotMatch(ask(text, { query: topic, precomputedFacts: warm }), hint, text);
  for (const scope of [other, 'qq:private:' + peer, 'wechat:group:42350']) {
    assert.doesNotMatch(ask(topic, { scope, precomputedFacts: warm }), hint, scope);
    assert.doesNotMatch(ask('杭州天气怎么样', { scope, precomputedFacts: warm }), hint, scope);
  }
  assert.doesNotMatch(ask(topic, { precomputedFacts: [] }), hint);
  assert.match(ask(topic), hint);
});

test('不点名时赛事和考试同样要求具体对象与活动都能对上', t => {
  for (const [content, specific, generic, different] of [
    ['我准备参加北京马拉松', '北京马拉松准备得怎么样了', '马拉松准备得怎么样了', '上海马拉松怎么样'],
    ['我准备参加南开大学考研', '南开大学考研准备得怎么样', '考研准备得怎么样', '复旦大学考研怎么样'],
  ]) {
    const { ask } = namedTrip(t, group, { content });
    assert.doesNotMatch(ask(generic), hint, generic);
    assert.doesNotMatch(ask(different), hint, different);
    assert.match(ask(specific), hint, specific);
  }
});

test('未点名时无关地点不影响唯一性，普通召回漏掉另一份同地计划仍须跳过', t => {
  const { ask, mem, warm } = namedTrip(t);
  const add = (scope, ownerUid, content) => mem.addFact({
    scope, ownerUid, content, importance: 4, nowMs: now - 9 * day, autoSupersede: false,
  });
  assert.ok(add(group, '84353', '下个月准备去成都旅行').ok);
  assert.match(ask(topic, { delivery: {} }), hint);
  checkPeerHint(ask('杭州最近下雨了', { delivery: {} }));
  assert.ok(add('group:42350', '84354', '明年准备去杭州旅行').ok);
  assert.doesNotMatch(ask('杭州最近下雨了', { precomputedFacts: warm }), hint);
  assert.doesNotMatch(ask(topic), hint);
  assert.doesNotMatch(ask(topic, { precomputedFacts: warm }), hint);
});

test('发言人在别群也有同地计划时，泛指不指定对象，重提自己的安排才可以按本人回访', t => {
  const { ask, mem } = namedTrip(t);
  assert.ok(mem.addFact({ scope: other, ownerUid: peer, content: '明年准备去杭州旅行，住在青峰客栈',
    importance: 4, nowMs: now - 9 * day }).ok);
  assert.doesNotMatch(ask('杭州最近下雨了'), hint);
  assert.doesNotMatch(ask(topic), hint);
  const self = ask('我的杭州旅行怎么安排');
  assert.match(self, hint);
  assert.doesNotMatch(self, /另一位群友|青峰客栈/);
});

test('同群点名具体公开计划可关心本人，24 小时起算、与本人回访共用原群冷却', t => {
  const { query, ask } = namedTrip(t, 'group:42350', { nowMs: now - day });
  assert.doesNotMatch(ask(peerQuestion, { nowMs: now - 1 }), hint);
  const prompt = ask();
  checkPeerHint(prompt);
  assert.doesNotMatch(prompt.split('\n').find(s => hint.test(s)), /杭州/);
  assert.doesNotMatch(query({ nowMs: now + 12 * hour - 1 }), hint);
  assert.match(query({ nowMs: now + 12 * hour }), hint);
  assert.doesNotMatch(ask(peerQuestion, { nowMs: now + 13 * hour }), hint);
});

test('同群点名支持行程简称，但不能把杭州银行或泛泛的行程算成杭州行', t => {
  const { ask } = namedTrip(t);
  assert.doesNotMatch(ask('小林的杭州银行业务办好了吗？'), hint);
  assert.doesNotMatch(ask('小林的行程定了吗？'), hint);
  assert.match(ask('小林的杭州行定了吗？'), hint);
});

test('点名时只看同群本轮明确指向，不能借名字把计划带去其他群或私聊', t => {
  const { ask, name, warm } = namedTrip(t);
  name.run('92351', uid, '小林');
  for (const scope of [other, 'private:' + peer, 'wechat:group:42350']) {
    assert.doesNotMatch(ask(peerQuestion, { scope, precomputedFacts: warm }), hint, scope);
  }
  for (const text of [
    '天气怎么样', '小林的天气怎么样', '小林子去杭州旅行了吗', '小林的北京旅行定了吗',
    '小林的杭州旅行已经取消了', '听说小林准备去杭州旅行', '别再问小林的杭州旅行了',
    '小林的杭州旅行是不是假的', '小林的杭州旅行肯定去不了', '小林的杭州旅行是真是假？',
  ]) assert.doesNotMatch(ask(text, { query: peerQuestion, precomputedFacts: warm }), hint, text);
  assert.doesNotMatch(ask(peerQuestion, { precomputedFacts: [] }), hint, '不借未召回的计划追问');
  assert.doesNotMatch(ask(peerQuestion, { claimTurn: null }), hint);
  assert.match(ask(), hint);
});

test('同群多人和重名都不猜对象，不凭其他群昵称或私聊称呼识别计划主人', t => {
  const { db, name, ask } = namedTrip(t);
  name.run('42350', '84353', '小鹿');
  assert.doesNotMatch(ask('小鹿和小林的杭州旅行定了吗'), hint);
  name.run('42350', '84354', '小林');
  assert.doesNotMatch(ask(), hint);
  assert.doesNotMatch(ask(topic), hint);
  assert.doesNotMatch(ask('杭州天气怎么样'), hint, '有重名时联想也不猜');
  db.prepare("DELETE FROM member_profiles WHERE user_id='84354'").run();
  name.run('92351', uid, '小林');
  const rename = db.prepare("UPDATE member_profiles SET nickname=?,dm_nickname='小林' WHERE group_id='42350' AND user_id=?");
  rename.run('小树', uid);
  assert.doesNotMatch(ask(), hint);
  assert.match(ask('小树的杭州旅行定了吗', { delivery: {} }), hint);
  rename.run('', uid);
  checkPeerHint(ask('杭州哪里好玩', { delivery: {} }), false);
  rename.run('我', uid);
  assert.doesNotMatch(ask('我的杭州旅行定了吗'), hint);
  rename.run('甲', uid);
  assert.match(ask('甲的杭州旅行定了吗'), hint);
});

test('同群他人重提时，只有计划本人的结案生效，其他群的结案也能挡住旧行程', t => {
  const { mem, ask } = namedTrip(t);
  const close = (userId, scope) => mem.recordEvent({ scope, userId, text: result, ts: now - day });
  close(peer, group);
  close(uid, dm);
  assert.match(ask(peerQuestion, { delivery: {} }), hint);
  assert.match(ask(topic, { delivery: {} }), hint);
  close(uid, third);
  assert.doesNotMatch(ask(), hint);
  assert.doesNotMatch(ask(topic), hint);
  assert.doesNotMatch(ask('杭州哪里好玩'), hint);
});

test('预热后重查群友本人归属、话题屏蔽与待核实记录，不请第三人代为核实', t => {
  const { mem, db, id, ask, warm } = namedTrip(t);
  const prompt = () => ask(peerQuestion, { precomputedFacts: warm, delivery: {} });
  const update = db.prepare('UPDATE memory_facts SET owner_uid=?, topic_blocked=? WHERE id=?');
  update.run('84353', 0, id);
  assert.doesNotMatch(prompt(), hint);
  update.run(uid, 1, id);
  assert.doesNotMatch(prompt(), hint);
  update.run(uid, 0, id);
  assert.match(prompt(), hint);
  const claim = mem.addFact({ scope: group, ownerUid: uid, source: 'agent',
    content: '听说他下个月准备去杭州旅行', nowMs: now - 2 * day });
  assert.ok(claim.pending);
  assert.doesNotMatch(prompt(), /主动回忆提示|待核实提示|听说/);
  assert.doesNotMatch(ask(topic), /主动回忆提示|待核实提示|听说/);
  assert.doesNotMatch(ask('杭州最近下雨了'), /主动回忆提示|待核实提示|听说/);
});

test('发言人自己也有相同目的地时，点名另一人的安排不能变成追问发言人', t => {
  const { ask, mem, name, db } = namedTrip(t);
  name.run('42350', '84353', '小鹿');
  assert.ok(mem.addFact({ scope: group, ownerUid: peer, content: '明年准备去杭州旅行，住在青峰客栈',
    importance: 4, nowMs: now - 9 * day }).ok);
  assert.doesNotMatch(ask(topic, { delivery: {} }), hint);
  const prompt = ask(peerQuestion, { delivery: {} });
  assert.match(prompt, /青峰客栈/);
  const lines = prompt.split('\n').filter(line => hint.test(line));
  assert.ok(lines.length <= 1);
  assert.doesNotMatch(lines.join(''), /青峰客栈|本轮发言人曾提过/);
  for (const text of ['问小鹿，小林的杭州旅行定了吗', '小鹿：小林的杭州旅行定了吗', '我想问问小林的杭州旅行']) {
    assert.doesNotMatch(ask(text, { delivery: {} }), /本轮发言人曾提过/, text);
    assert.doesNotMatch(ask(text, { scope: other, delivery: {} }), hint, text);
  }
  assert.doesNotMatch(ask('小林的行程定了吗'), hint);
  db.prepare("UPDATE member_profiles SET nickname='甲' WHERE group_id='42350' AND user_id=?").run(uid);
  for (const text of ['甲聊杭州旅行吗', '甲杭州旅行有计划吗', '甲的杭州旅行肯定去不了', '甲的杭州旅行是不是假的']) {
    assert.doesNotMatch(ask(text, { delivery: {} }), hint, text);
  }
  assert.doesNotMatch(ask('甲聊杭州旅行吗', { scope: other, delivery: {} }), hint);
  assert.match(ask('甲的杭州行定了吗？', { delivery: {} }), /另一位群友/);
  assert.match(ask('我想聊聊杭州旅行怎么办', { delivery: {} }), /本轮发言人曾提过/);
  db.prepare("UPDATE member_profiles SET nickname='杭州' WHERE group_id='42350' AND user_id=?").run(uid);
  assert.doesNotMatch(ask('杭州的行程定了吗'), hint, '目的地恰好是群友的昵称时不猜');
});

test('普通行程问句里的“的”和“去”不应被当作群友名字而失去本人回访', t => {
  const { query } = namedTrip(t);
  for (const text of ['杭州旅行的景点有推荐吗？', '什么时候去杭州旅行好？', '杭州的行程怎么排', '请问杭州旅行怎么玩？']) {
    for (const scope of [group, other]) {
      const prompt = query({ scope, query: text, claimTurn: turn(text), delivery: {} });
      assert.match(prompt, hint, scope + ' ' + text);
      assert.doesNotMatch(prompt, /另一位群友/);
    }
  }
});

test('独立回访函数也必须严格绑定本人、时间和会话类型，不接受仅凭 query、hooks 或阶段标签的提示', () => {
  const fact = { id: 100, ownerUid: uid, content: plan, scope: group, visibility: 'public', updatedAt: now - 8 * day };
  const run = (patch, opts) => buildProactiveMemoryRecallHint({ currentScope: group, currentTurn: turn(),
    queryText: topic, facts: [{ ...fact, ...patch }], nowMs: now, ...opts });
  for (const patch of [
    { scope: 'wechat:group:42350' }, { scope: 'global', visibility: 'global' },
    { scope: dm, visibility: 'dm' }, { visibility: 'owner_only' }, { ownerUid: '' }, { ownerUid: peer },
    { updatedAt: 0 }, { content: '去年去杭州旅行过', timelinePhase: 'future_plan' },
    { content: '下个月准备去重庆旅行', hooks: topic },
  ]) assert.equal(run(patch), null, JSON.stringify(patch));
  assert.equal(run({}, { currentTurn: null }), null);
  assert.equal(run({}, { currentTurn: turn(topic, peer) }), null);
  assert.equal(run({}, { currentScope: dm, isPrivateSession: true }), null);
  assert.equal(run({}, { currentScope: 'wechat:group:42350' }), null);
  assert.equal(run({ scope: 'group:42350' }).factId, 100);
  assert.equal(run({ updatedAt: now - day + 1 }), null);
  assert.equal(run({ updatedAt: now - day })?.factId, 100);
  assert.equal(run({ updatedAt: now - day }, { minCooldownDays: 2 }), null);
  assert.equal(run({ updatedAt: now - 2 * day }, { minCooldownDays: 2 })?.factId, 100);
  const across = run({ scope: other });
  assert.equal(across.factId, 100);
  assert.match(across.hint, hint);
  assert.doesNotMatch(across.hint, /杭州|下个月|92351/);
});
