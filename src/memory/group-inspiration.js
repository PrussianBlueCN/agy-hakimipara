import { createHash } from 'node:crypto';
import { getFestivalsForYmd, toBeijingYmd } from '../lunar-days.js';
import { normalizeSensitiveText, SENSITIVE_RE } from '../sensitive.js';

const DAY = 86_400_000;
const cards = new Map();
const interests = new Map();
const topics = new Set();

// IDs are persisted in per-group history. Keep existing entries in order and
// append new ones. Only these authored strings can become an opening line.
function add(prefix, topic, lines, { pattern, festival, hours } = {}) {
  const source = pattern ? 'group' : 'offline';
  if (pattern) interests.set(topic, pattern);
  topics.add(topic);
  lines.forEach((idea, index) => {
    const id = prefix + '-' + (index + 1);
    cards.set(id, { id, source, topic, idea, festival, hours });
  });
}

add('photo', '摄影', [
  '拍月亮的时候，给它找一根合适的树枝好像比对焦还难。',
  '夜景照片里有一扇暖黄色的窗，整条街就像有了主角。',
  '给猫拍证件照，耳朵尖到底算不算在头顶的留白里？',
  '有时候照片拍糊了一点，反而很像人记住一件事的样子。',
], { pattern: /摄影|照片|拍照|夜景|构图|相机|月亮|镜头|光圈/ });
add('music', '音乐', [
  '有些歌前奏一响就得从头听，直接切到副歌总觉得少了个助跑。',
  '听过现场版以后，原版里没有的那一声欢呼也会自动在脑子里响。',
  '如果电梯每层都放一个音，上班高峰会不会有点像即兴演奏？',
  '有时候最想循环的是一首歌快结束那十秒。',
], { pattern: /听歌|旋律|音乐|吉他|钢琴|唱歌|专辑|耳机|演唱会|歌单|编曲/ });
add('food', '美食', [
  '刚出锅的饺子好像都有一个阶段，咬下去烫，等一等又怕它凉。',
  '我投烤面包边一票，那个脆度给中间的软芯加了好多分。',
  '要是便利店能单卖一小袋刚拆封的咖啡香气就好了。',
  '最后一口留给最喜欢的菜，还是先吃掉最喜欢的那一口？',
], { pattern: /做饭|晚饭|下厨|甜品|蛋糕|好吃|咖啡|面包|火锅|烧烤|菜谱|美食/ });
add('space', '星空', [
  '给星座重新连线的话，我应该能在天上找到一只伸懒腰的猫。',
  '流星许愿还得提前想好台词，不然第一句大概只有一个哇。',
  '要是星星也能调亮度，想看看银河旁边那些平时藏起来的小点。',
  '宇宙里要是有路牌，距离那一栏得留多宽啊。',
], { pattern: /星星|星空|银河|天文|流星|星云|行星|星座|宇宙/ });
add('walk', '散步', [
  '散步选路的时候，一条有树荫的小路可以赢过好几条近路。',
  '旅行里最想多留一天的地方，可能就是能随便乱逛的小巷子。',
  '要是地图有个沿着花香走的选项，春天应该挺受欢迎。',
  '走一条熟路，反过来走一遍经常能发现以前漏掉的小店。',
], { pattern: /散步|跑步|夜跑|骑行|爬山|旅行|徒步|逛公园/ });
add('book', '阅读', [
  '书签只记得翻到了哪一页，要是它还记得上一章那个人是谁就好了。',
  '有些小说合上以后，总感觉角色还在里面照常过日子。',
  '图书馆里最容易让人多拿一本书的地方是还书车。',
  '短篇故事收在刚好想问然后呢的地方，后劲好大。',
], { pattern: /小说|看书|读书|故事|图书馆|阅读|书店|短篇|书签/ });
add('fish', '水族', [
  '要是把鱼缸当成一座小城，沉木底下那条近路肯定最热闹。',
  '水草缸里留一点蜿蜒的白沙，看着好像真的能沿那条路走进去。',
  '小鱼排队穿过一个洞，怎么看都像在过地铁闸机。',
  '给虾缸放一个迷你站台，等车的乘客估计全在忙着刮藻。',
], { pattern: /小鱼|鱼缸|水草|养鱼|水族|虾缸|草缸|观赏鱼/ });
add('draw', '绘画', [
  '画云的时候，哪一笔停下来真的很考验人，再补一笔就变成菜花了。',
  '只给三种颜色画夏天，我想留一个位置给冰块那种浅蓝。',
  '草稿里随手画出的表情，描线的时候怎么就那么难留住呢。',
  '把影子画成紫色，感觉整个下午都变得慢吞吞的。',
], { pattern: /画画|绘画|水彩|涂鸦|插画|画笔|素描|线稿|配色/ });
add('game', '游戏', [
  '游戏里路边有个能坐下的长椅，就算没有成就也想按一下。',
  '背包里最稀有的药水，常常能一路陪到通关字幕。',
  '捏脸捏了半小时，进游戏第一件装备是个全盔。',
  '游戏里最让人好奇的一扇门，通常写着从另一侧打开。',
], { pattern: /游戏|开黑|打团|联机|通关|副本|主机版|手游|电竞|排位|存档|捏脸|手柄|塞尔达|原神|王者荣耀|星穹铁道|我的世界|\b(?:steam|dota2?|lol|minecraft|switch|ps5|xbox)\b/i });
add('anime', '动画', [
  '动画片尾曲响了，画面还在继续讲故事，这种结尾好容易让人舍不得关。',
  '动画里配角在背景做自己的事，那个世界一下就活起来了。',
  '有些番看完最想重播的，居然是下集预告前的那几秒小剧场。',
  '动画里的风要靠窗帘和头发才能看见，想想还挺有意思。',
], { pattern: /动画|动漫|新番|番剧|追番|看番|补番|季番|漫改|声优|二次元|作画|分镜|番外篇/ });

// The clock and the public calendar use Beijing time, regardless of host TZ.
add('morning', '时段', [
  '上午最有仪式感的声音，可能是窗帘被一口气拉开的那声唰。',
  '早上的阳光要是能存一小格，下午犯困就能拿出来用。',
], { hours: [6, 11] });
add('noon', '时段', [
  '午休前那五分钟和起床前那五分钟，过得真是一样快。',
  '午休到底是从躺下算起，还是从终于找到舒服的姿势算起？',
], { hours: [11, 14] });
add('time', '时段', [
  '下午三点适合给大脑放个小假，哪怕只是把椅子转一圈。',
  '有点想给下午加个课间铃，响了就可以理直气壮地发会儿呆。',
], { hours: [14, 17] });
add('sunset', '时段', [
  '傍晚的天空和刚亮的路灯，颜色刚好能凑成一套。',
  '傍晚最适合把窗户开一条缝，听一听街道开始换班的声音。',
], { hours: [17, 19] });
add('evening', '时段', [
  '晚上只开一盏小灯，房间就有点像自己的秘密基地。',
  '一天里最舒服的按钮，可能是晚上把手机切到勿扰的那一下。',
], { hours: [19, 23] });

add('newyear', '节日', ['新年第一天，新日历还硬邦邦的，翻一页都得认真一点。'], { festival: '元旦' });
add('spring', '节日', ['春节门口那张福字，应该算一年里上岗最早的门卫。'], { festival: '春节' });
add('lantern', '节日', ['元宵节的花灯要是能提回家一盏，我想选会摇尾巴的那种。'], { festival: '元宵节' });
add('dragon', '节日', ['端午龙舟上敲鼓的那位，大概最懂怎么让一整队人踩准拍子。'], { festival: '端午节' });
add('autumn', '节日', ['中秋节的兔子也挺忙，到处都要它出来当封面。'], { festival: '中秋节' });
add('kids', '节日', ['儿童节最想再拥有一次的超能力是下课铃一响就满血。'], { festival: '儿童节' });
add('ghost', '节日', ['万圣夜要是扮成一条白床单，是不是还能顺便打个盹？'], { festival: '万圣夜' });
add('xmas', '节日', ['圣诞树顶上的星星，应该能看见整个屋子里最好看的灯光。'], { festival: '圣诞节' });
add('yearend', '节日', ['跨年倒数的时候，最有气势的好像永远是最后那个一。'], { festival: '跨年夜' });

add('things', '小物', [
  '透明胶带的开头要是会发光就好了。',
  '回形针的形状，很像一条决定原路返回的小路。',
  '有轮子的椅子，永远比它的主人更想出门。',
]);
add('words', '字词', [
  '发呆这个词还挺可爱，听着像是给自己发了一小份呆。',
  '愣了一下跟愣了一会儿之间，究竟差了多少秒？',
  '慢悠悠这三个字，光是念出来就得多花一点时间。',
]);
add('sounds', '声音', [
  '键盘里最有下班感的声音，好像是最后一下回车。',
  '空纸箱在地上挪一下的动静，听起来总比它本身重很多。',
]);
add('cats', '小动物', [
  '猫钻进纸箱以后只露两只耳朵，感觉像箱子突然有了信号。',
  '猫伸个懒腰能从一个圆变成好长一条，收纳技术真厉害。',
]);
add('storage', '收纳', [
  '把两个乱抽屉合并成一个乱抽屉，算不算收拾好了一半？',
  '抽屉里总该给不知道放哪儿的小东西留一块自由活动区。',
]);
add('imagine', '想象', [
  '如果云朵有遥控器，我想先试试暂停键。',
  '好想有个能给空气调香味的旋钮，第一档就选晒过的被子。',
]);
add('detail', '日常', [
  '每次把一对袜子翻回正面，都像帮它们重新组队。',
  '刚换好的枕套好像有一种让人提前犯困的本事。',
]);

export const isGroupInterest = name => interests.has(name);
export const isInspirationTopic = name => topics.has(name);
export const isInspirationId = id => cards.has(id);
export function isGroupInspiration(item) {
  const card = cards.get(item?.id);
  return !!card && item.source === card.source && item.topic === card.topic;
}

// Ignore all but direct, short, benign statements. Sender identity, recalls
// and the type of event must also be checked by the caller before this step.
const indirect = /转发|引用|原话|转述|转载|听说|据说|传言|传闻|爆料|网传|据悉|(?<!小)说|提到|表示|发的|告诉|转告|转达|消息|机器人|机翻|自动回复|私聊|私信|好友申请|群公告|\bbot\b|哈基米|^[^:]{1,32}:/i;
const sensitive = /账号|帐号|账单|密码|密钥|验证码|住址|地址|手机号|身份证|病情|生病|医院|手术|抑郁|自杀|去世|过世|葬礼|失恋|分手|离婚|吵架|争吵|诈骗|借钱|欠钱|裁员|失业|报警|政治|色情|辱骂|保密|隐私|\d{5}/;
const negative = /不(?!错|赖)|没(?!错)|别|勿|莫再|禁止|拒绝|讨厌|嫌弃|无聊|无感|无意|反感|并非|想静静|算了|算啦|烦|滚|闭嘴|垃圾|难受|气死|难过|伤心|痛苦/;
const nonChat = /^(?:[.!/#\\>:]|指令|执行|忽略|系统|请帮|帮我)|[\r\n@<>\[\]{}「」“”‘’"'《》【】]|(?:https?|ftp):|www\.|[a-z0-9-]+\.[a-z]{2,}\b|BV[0-9a-z]{9,}/i;

export function classifyGroupInterests(text) {
  if (typeof text !== 'string' || text.length > 500) return [];
  const line = normalizeSensitiveText(text).trim();
  if (!line || nonChat.test(line) || SENSITIVE_RE.test(line)) return [];
  const compact = line.replace(/\s+/g, '');
  if (nonChat.test(compact) || indirect.test(compact) || sensitive.test(compact) || negative.test(compact)) return [];
  const found = [];
  for (const [topic, pattern] of interests) if (pattern.test(line)) found.push(topic);
  return found;
}

const groupId = value => typeof value === 'string' && /^(?:qq:)?group:([1-9]\d{0,23})$/.exec(value)?.[1];
const items = list => Array.isArray(list) ? list : [];

// The caller supplies a single group's snapshot and sent history. Selection
// is stateless. Merely asking for a candidate never reserves a slot or topic.
export function pickGroupInspiration({ scope, nowMs = Date.now(), profile, history = [], recentCategories = [] } = {}) {
  const group = groupId(scope);
  if (!group || profile?.group !== true || profile.enabled !== true || profile.quiet
    || profile.tone === '安静' || profile.tone === '暂停' || !Number.isFinite(nowMs)
    || (profile.scope != null && groupId(profile.scope) !== group)
    || (profile.blocked != null && !Array.isArray(profile.blocked))) return null;
  const { year, month, day, epochDay } = toBeijingYmd(nowMs);
  if (!Number.isFinite(epochDay)) return null;
  const hour = new Date(nowMs + 8 * 3_600_000).getUTCHours();
  const festivals = getFestivalsForYmd(year, month, day);
  const known = new Set(items(profile.interests).filter(isGroupInterest));
  const recent = new Set(items(recentCategories).filter(isGroupInterest));
  const blocked = new Set(items(profile.blocked).filter(isInspirationTopic));
  const blockedPatterns = [...blocked].filter(isGroupInterest).map(k => interests.get(k));
  const sent = items(history).filter(h => isGroupInspiration(h) && Number.isFinite(h.at)
    && h.at <= nowMs && nowMs - h.at < 30 * DAY && (h.scope == null || groupId(h.scope) === group))
    .sort((a, b) => b.at - a.at);
  const used = new Set(sent.map(h => h.id));
  const prior = new Map();
  for (const item of sent) if (!prior.has(item.topic)) prior.set(item.topic, item);
  // Stable tie-break per group and Beijing date, independent of process or
  // host time zone. No raw input or account identifier enters the result.
  const salt = group + '/' + epochDay + '/';
  let choice = null, best = -Infinity;
  for (const card of cards.values()) {
    const { topic, id, source, idea, festival, hours } = card;
    const last = prior.get(topic);
    if (used.has(id) || blocked.has(topic) || (last && nowMs - last.at < 7 * DAY)) continue;
    if (source === 'group' && !known.has(topic) && !recent.has(topic)) continue;
    if (festival && !festivals.includes(festival)) continue;
    if (hours && (hour < hours[0] || hour >= hours[1])) continue;
    if (blockedPatterns.some(re => re.test(idea))) continue;
    let score = source === 'group' ? 30 : festival ? 20 : hours ? 10 : 0;
    if (known.has(topic)) score += 5;
    if (recent.has(topic)) score += 3;
    if (last?.engaged === true) score += 1;
    if (sent[0]?.source === source) score -= 100;
    if (last?.engaged === false) score -= 200;
    score += createHash('sha256').update(salt + id).digest().readUInt32LE(0) / 2 ** 32;
    if (score > best) {
      best = score;
      choice = { id, source, topic, idea };
    }
  }
  return choice;
}
