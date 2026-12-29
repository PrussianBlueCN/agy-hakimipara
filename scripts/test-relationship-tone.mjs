import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  formatMultiDimAffectionPrompt, hasRecentRelationshipHurt, normalizeAffectionConfig,
  resolveCompositeRelationshipProfile,
} from '../src/affection-system.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';

const quality = { relationshipMode: 'quality' };
const DAY = 86_400_000;
const now = Date.now();
const tone = data => formatMultiDimAffectionPrompt({ ...quality, ...data });
const row = values => ({ relationship_limits_json: JSON.stringify(values) });

test('关系模式只认显式 quality，其他设置的局部保存不改变已选模式', () => {
  for (const mode of [undefined, null, true, 1, 'on', 'QUALITY', ' quality ', ['quality'], {}]) {
    assert.equal(normalizeAffectionConfig({ relationshipMode: mode }).relationshipMode, 'legacy');
  }
  assert.equal(normalizeAffectionConfig(Object.create(quality)).relationshipMode, 'legacy');
  assert.equal(normalizeAffectionConfig(quality).relationshipMode, 'quality');
  assert.equal(normalizeAffectionConfig({ enabled: false }, quality).relationshipMode, 'quality');
  assert.equal(normalizeAffectionConfig({ relationshipMode: 'legacy' }, quality).relationshipMode, 'legacy');
  const old = { affinity: 12, intimacy: 85, familiarity: 90, recentHurt: true };
  assert.equal(resolveCompositeRelationshipProfile(old).label, '熟络伙伴');
  assert.match(formatMultiDimAffectionPrompt(old), /好感:12.*熟络伙伴/);
});

test('高熟悉或高亲密不代替喜欢，喜欢也不自动建立默契、信任或交心', () => {
  const cold = tone({ affinity: -3, familiarity: 90, intimacy: 92, trust: 88 });
  assert.match(cold, /熟悉但疏远.*老梗.*信赖.*不主动深聊/);
  const neutral = tone({ affinity: 12, familiarity: 90, intimacy: 94 });
  assert.match(neutral, /熟悉但平淡.*不必热络/);
  assert.doesNotMatch(cold + neutral, /熟络伙伴|灵魂搭子|偏心|爱玩梗|初识群友/);
  const warm = tone({ affinity: 85, trust: 9, intimacy: 6, familiarity: 3 });
  assert.match(warm, /主动关心.*不假定已有默契.*需核实.*不主动深聊/);
  assert.match(tone({ affinity: 22, familiarity: 28, trust: 60, intimacy: 48 }), /双方都乐在其中.*信赖.*共同经历/);
});

test('24 小时边界依据实际扣分时间，忽略无效时间、未来道歉和更早的道歉', () => {
  const hurt = row({ lastHurtAt: now });
  assert.equal(hasRecentRelationshipHurt(hurt, now - 1), false);
  assert.equal(hasRecentRelationshipHurt(hurt, now), true);
  assert.equal(hasRecentRelationshipHurt(hurt, now + DAY - 1), true);
  assert.equal(hasRecentRelationshipHurt(hurt, now + DAY), false);
  for (const [offset, active] of [[-1, true], [1, false], [200, true]]) {
    assert.equal(hasRecentRelationshipHurt(row({ lastHurtAt: now, lastApologyAt: now + offset }), now + 120), active);
  }
  for (const bad of [null, {}, { relationship_limits_json: '{' }, row({ lastHurtAt: true }), row({ lastHurtAt: 'x' })]) {
    assert.equal(hasRecentRelationshipHurt(bad, now), false);
  }
});

test('近期扣分时只传当前分寸，不传旧阶段话术、计分信息、里程碑或情绪原话', () => {
  const scores = {
    affinity: 91, familiarity: 80, trust: 84, intimacy: 93, recentHurt: true, streakDays: 48, locked: true,
    imprint: { createdAt: now, label: '私密情绪原话' }, milestones: [{ text: '私密事件原话' }],
  };
  assert.match(tone(scores), /暂时留点距离.*别翻旧账/);
  assert.doesNotMatch(tone(scores), /\d|思慕|偏爱|私密|锁定|🔒|灵魂搭子|打分/);
  assert.equal(tone({ ...scores, includeHint: false }), '【相处·暂时留点距离】');
});

function open(t, options = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'relationship-tone-'));
  const mem = createSqliteMemoryEngine({ stateDir, affectionConfig: quality, ...options });
  const db = new DatabaseSync(mem.dbPath);
  t.after(() => { db.close(); mem.close(); rmSync(stateDir, { recursive: true, force: true }); });
  const add = ({ gid = '1001', uid = '65001', score = 21, at = now, hurt = at, familiarity = 40 } = {}) => {
    db.prepare(`INSERT INTO member_profiles(group_id, user_id, nickname, affinity, trust, intimacy, affinity_updated_at,
      familiarity, familiarity_state_json, relationship_limits_json) VALUES (?,?,?, ?,15,75,?,?,?,?)`)
      .run(gid, uid, '小明', score, at, familiarity, JSON.stringify({ lastAt: at }), JSON.stringify({ lastHurtAt: hurt }));
  };
  const inject = (nowMs = now, scope = 'qq:group:1001') => mem.buildPromptInjection({
    scope, speakerId: '65001', nowMs, query: '嗨', suppressRecentRepeats: false,
  });
  return { mem, db, add, inject };
}

test('真实画像缓存能随 24 小时到期、道歉、关闭和切换模式即时更新', t => {
  const { mem, db, add, inject } = open(t);
  add();
  assert.match(inject(), /暂时留点距离/);
  assert.match(inject(now + DAY), /相处愉快/);
  db.prepare('UPDATE member_profiles SET relationship_limits_json=?').run(
    JSON.stringify({ lastHurtAt: now, lastApologyAt: now + 1 }),
  );
  assert.match(inject(now + 2), /逐步缓和/);
  assert.match(inject(now + DAY), /相处愉快/);
  mem.setAffectionConfig({ enabled: false });
  assert.doesNotMatch(inject(), /相处·|互动好感|好感:/);
  mem.setAffectionConfig({ enabled: true, relationshipMode: 'legacy' });
  assert.match(inject(), /好感:21.*熟络伙伴/);
  mem.setAffectionConfig(quality);
  assert.match(inject(), /暂时留点距离/);
});

test('从 24 扣到 21 后引用“哦”不能抹去边界，明确道歉可以缓和但不能恢复全部分数', t => {
  const { mem, add, inject } = open(t);
  add({ score: 24, at: now - 5000, hurt: 0 });
  const target = { groupId: '1001', userId: '65001' };
  const adjust = (eventKind, delta, nowMs) => mem.applyAffectionDelta({
    ...target, eventKind, delta, eventId: 'synthetic-' + eventKind, nowMs, reason: '不应该进入相处提示的评语',
  });
  assert.equal(adjust('banter', -4, now - 4000).afterScore, 24);
  assert.match(inject(now - 4000), /相处愉快/);
  const hurt = adjust('hurt', -3, now - 3000);
  assert.equal(hurt.afterScore, 21);
  assert.equal(hurt.compositeProfile.key, 'reserved');
  mem.recordEvent({
    ...target, scope: 'qq:group:1001', nickname: '小明', text: '哦', isDirectToBot: true, ts: now - 2000,
  });
  assert.equal(mem.getMemberDetail(target).profile.affinity, 21);
  assert.match(inject(now - 2000), /暂时留点距离/);
  const apology = adjust('apology', 5, now - 1000);
  assert.equal(apology.afterScore, 22);
  assert.equal(apology.compositeProfile.key, 'repairing');
  assert.match(inject(now), /逐步缓和.*保留边界/);
  assert.match(inject(now + DAY), /相处愉快/);
  assert.doesNotMatch(inject(now), /评语|好感:|近期印象|记忆点/);
});

test('跨平台绑定取最新关系，旧高分和活跃度都不能覆盖本次扣分', t => {
  const { mem, add, inject } = open(t, { getIdentityLinks: [{ qq: '65001', wechat: '75001', enabled: true }] });
  add({ score: 88, at: now - DAY, hurt: 0 });
  add({ gid: 'wechat:private', uid: '75001', score: 21, at: now - 1000, familiarity: 34 });
  const detail = mem.getMemberDetail({ groupId: '1001', userId: '65001' }).profile;
  assert.equal(detail.affinity, 21);
  assert.equal(detail.familiarity, 40);
  assert.equal(detail.compositeProfile.key, 'reserved');
  // 拍一拍只认本群已有行，不能因为绑定过就给一个没有发言记录的群补分。
  assert.equal(mem.getMemberAffinity('1002', '65001', null), null);
  assert.match(inject(), /暂时留点距离/);
  assert.doesNotMatch(inject(), /熟络伙伴|灵魂搭子|私密事件原话|好感:/);
});

test('关闭合并时私聊和群聊只拿各自的关系，零好感的熟人也能认人', t => {
  const { mem, add, inject } = open(t, { affectionConfig: { ...quality, mergeAllUserAffection: false } });
  add();
  add({ gid: 'private', score: 0, hurt: 0 });
  assert.match(inject(), /暂时留点距离/);
  assert.match(inject(now, 'qq:private:65001'), /熟悉但平淡/);
  assert.equal(mem.getMemberAffinity('1002', '65001', -1), -1);
});

test('缺失私聊档案时，预检和落库都沿用最新关系，保留熟悉度及防刷状态', async t => {
  const { mem, db, add } = open(t);
  add({ score: 90, at: now - DAY, hurt: 0 });
  add({ gid: '1002', score: 21, at: now - 1000, familiarity: 50 });
  db.prepare('UPDATE member_profiles SET emotion_imprint_json=?, milestones_json=?, affinity_note=?')
    .run('{"label":"仅原群印记"}', '[{"text":"仅原群纪念"}]', '仅原群备注');
  db.prepare(`INSERT INTO raw_events(scope,group_id,user_id,nickname,text,created_at)
    VALUES ('qq:private:65001','private','65001','小明','我周末喜欢用老相机去公园拍猫',?)`).run(now - 400);
  let preview;
  const outcome = await mem.consolidateMemberAsync({
    groupId: 'private', userId: '65001', nowMs: now, allowBootstrapPrivate: true,
    llmConsolidate: async input => {
      preview = input.stats.affinity;
      return { summary: '周末会去公园拍猫。', tags: ['拍猫'], aliases: [], facts: [], jokes: [], relations: [] };
    },
  });
  assert.equal(preview, 21);
  assert.equal(outcome.ok, true, outcome.reason);
  const profile = db.prepare("SELECT * FROM member_profiles WHERE group_id='private' AND user_id='65001'").get();
  assert.equal(profile.affinity, 21);
  assert.equal(profile.familiarity, 50);
  assert.equal(JSON.parse(profile.familiarity_state_json).lastAt, now - 1000);
  assert.equal(hasRecentRelationshipHurt(profile, now), true);
  assert.deepEqual(JSON.parse(profile.emotion_imprint_json), {});
  assert.deepEqual(JSON.parse(profile.milestones_json), []);
  assert.equal(profile.affinity_note, '');
  assert.equal(mem.getMemberDetail({ groupId: '1002', userId: '65001' }).profile.affinityNote, '仅原群备注');
  assert.equal(mem.getMemberDetail({ groupId: 'private', userId: '65001' }).profile.affinityNote, '');
  assert.match(db.prepare("SELECT milestones_json FROM member_profiles WHERE group_id='1002'").get().milestones_json, /仅原群纪念/);
});
