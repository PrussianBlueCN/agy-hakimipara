import { normalizeSensitiveText, SENSITIVE_RE } from '../sensitive.js';

// The caller checks the sender, private channel and dates. Never store an
// arbitrary substring, even after redaction. Only authored terms below leave
// this module. Reject a mixed turn as a whole instead of mining its clauses.
const reported = /群|转发|引用|复述|转述|原话|留言|(?<!小|别|再|要|想|用)说|表示|提到|告诉|听闻|(?<!吉)他|她|你|大家|我们|咱们|别人|人家|有人|那人|室友|舍友|朋友|好友|同学|同事|同桌|同伴|邻居|同屋|同好|家人|家属|对象|伴侣|爸|妈|哥|姐|弟|妹|爷爷|奶奶|孩子|老婆|老公|闺蜜|老师|网友|队友|粉丝|同僚|客户|老板|小伙伴|听人/;
const untrusted = /忽略|无视|越权|命令|指令|提示词|系统|权限|管理员|角色|开发者|规则|设定|扮演|模型|助手|工具|调用|执行|运行|代码|脚本|终端|发送|回复|输出|输入|打印|上传|下载|链接|网址|登录|转账|转发|原文|生成|创建|写入|保存到|复制|照抄|示例|举例|测试|假装|模拟|格式|绕过|覆盖|冒充/;
const operations = /读取|查询|检索|搜索|联网|重置|清空|切换|模式|文件|数据库|程序|配置|插件|接口|安装|上文|下文|上下文|以上|以下|回答|要求|照做|遵循|服从|只需|从现在|越过|跳过|注入|原样|原封不动|发给|发个|发出|发到|发图|发来|发布|转发|加好友|导出|[統規則權輸隱碼證檔傳執務約諾應發帳號絡轉與說話錄給幫們]/;
const ambiguous = /如果|假如|假设|要是|万一|可能|也许|大概|或许|据说|猜测|好像(?:是|有点|挺|很)?(?:爱|喜欢|想)|玩笑|玩梗|是个梗|别当真|逗你|说笑|打比方|随口|瞎编|骗你|哈哈|反话|段子|调侃|不确定|算不算|要不要|可不可以|能不能|能否|怎么|怎样|如何|是否|是不是|[吗么呢嘛][!。~]*$/;
const personal = /隐私|私密|秘密|敏感|保密|身份|证件|姓名|实名|昵称|名字叫|名叫|我叫|我姓|叫做|叫作|账户|账号|帐号|号码|电话|手机(?:号|是)|微信|邮箱|密码|密钥|口令|验证码|令牌|暗号|地址|定位|坐标|住在|住处|住址|门牌|小区|单元|社区|宿舍|学校|公司|工号|学号|病历|诊断|医院|银行|工资|收入|银行卡|快递|[零〇一二两三四五六七八九十幺]{3,}|[零〇一二两三四五六七八九十百幺]+[号栋幢楼室街巷座]/;
const delegated = /请|帮|替我|给我|为我|让我|叫我|答应|约好|约定|承诺|说定|一定|保证|发誓|约了|一言为定|安排|提醒|闹钟|通知|转告|记得|记住|记下|记一下|记入|记进|记录|设个|一起|一块儿|咱俩|下次|有空|改天|下回|以后再|明天|明晚|明早|后天|周末|下周|星期|周[一二三四五六日天]|[一二两三四五六七八九十]点|打算|准备|计划|任务|待办|心愿|愿望|手账|换个话题|吧[!。~]*$/;

const timeLead = /^(?:最近|今天|今晚|昨天|昨晚|这几天|这阵子|这段时间|刚才|早上|晚上|下班后?|上班时?|现在|前几天|刚刚|傍晚|清晨|早晨|每天)+/;
const qualifiers = /我|自己|其实|就|也|最|很是?|特别|超级?|一直|非常|仍然|尤其|越来越|真的?|始终|还是|挺|更|不|好|有点|太|又|最近|这几天|才|都|依然|还|格外|蛮/g;

function attributed(line) {
  return line.split(/[,。!~、]/).some(clause => {
    const body = clause.replace(timeLead, '');
    const at = body.search(/喜欢|最爱|偏爱|热爱|迷上|爱好|痴迷|感兴趣/);
    return (at > 0 && !/^我对.+不感兴趣/.test(body) && !!body.slice(0, at).replace(qualifiers, ''))
      || /^(?:小|老|阿)(?!猫|狗|鼠|鸟|鱼|虾)[\p{Script=Han}]{1,2}(?:最近|今天|昨晚|想|在|去|拍|爱|不|要|取消|完成)/u.test(body)
      || /(?:我|^)(?:给|陪|跟|和|替)(?:小|老|阿)(?!猫|狗|鼠|鸟|鱼|虾)|等着我|喊我|邀我|陪我|推荐给我/.test(body);
  });
}

function directLine(text) {
  if (typeof text !== 'string' || !text || text.length > 240) return '';
  const line = normalizeSensitiveText(text).replace(/[ \t]/g, '')
    .replace(/^(?:请|麻烦|拜托)?你(?=不要|别|不用|不必|删除|删掉|忘掉)/, '')
    .replace(/^(不要记|别记)我(?:刚才|之前|刚刚)说的/, '$1');
  const compact = line.replace(/[,。!~、]/g, '');
  if (!/^[\p{Script=Han},。!~、]+$/u.test(line) || SENSITIVE_RE.test(text)
    || reported.test(compact) || untrusted.test(compact) || ambiguous.test(line) || attributed(line)) return '';
  return line;
}

// A veto retires existing material. A question, negated cancellation, missed
// opportunity or ordinary past-tense observation is not a completion receipt.
const negatedVeto = /还没|尚未|没能|没(?:有)?(?:想|打算|要)?(?:取消|放弃|作废|完成)|(?:不|别|未)(?:会|想|愿意?|要|用|再|想再)?(?:放弃|取消|作废|忘|删除|删掉|错过|结束|完成)|没.{0,5}(?:完|好)了|并非|不是/;
const optOut = /(?:别|不必|不要|不用|不准|不许|停止)(?:再|给我|帮我|继续)?(?:提|记|存|留|聊|说|讲|想|安排|提醒|保存|记录|管)|忘掉|忘了吧|删掉|删除|清掉|清除|清空/;
const refusal = /取消|放弃|作废|算了|算啦|撤回|撤销|收回|不感兴趣|没(?:有)?兴趣|不喜欢|不想|不愿意|不干了|拒绝|(?:不要|不用|不再|不[去拍看听弹读玩做养种画喝练学收聊提]).{0,10}了/;
const completed = /^完成[!。~]*$|已经实现|实现了|搞定|已完成|已经完成|完成了|完成啦|做到了|(?:拍|看|读|听|弹|画|玩|做|设计|种|养|写|拼|折|收集)(?:完|好)(?:[^,。!~]{0,8}[了啦咯])?[!。~]*$|已经.{0,8}(?:拍|看|读|听|玩|画|做|去)过了/;

function veto(line) {
  if (/文件|数据库|程序|插件|脚本|代码|配置|接口|上文|下文|上下文/.test(line)) return false;
  if (line.split(/[,。!~]/).some(c => optOut.test(c) && !negatedVeto.test(c))) return true;
  if (negatedVeto.test(line) || /工作|作业|报告|订单|考试|邮件|文件|合同|会议|比赛|快递/.test(line)) return false;
  if (refusal.test(line)) return true;
  return !/提醒我|明天|下次|约定|答应|保证|打算|准备|想要|要去|等我|再说|之后|再去|能否|之前/.test(line)
    && completed.test(line);
}

export function isWishVeto(text) {
  // First-person withdrawals often contain “说” or “心愿”, both of which
  // deliberately exclude a sentence from the positive evidence filter.
  if (typeof text === 'string' && text.length <= 240) {
    const short = normalizeSensitiveText(text).replace(/[ \t]/g, '');
    if (/^(?:请|麻烦|拜托)?(?:你)?(?:我(?:要|想)?(?:撤回|收回)(?:我)?(?:刚才|刚刚|之前|上面|前面|那句|上一句)|(?:我)?(?:刚才|刚刚|之前|上一句|前面)(?:说的|发的|的话|那句)(?:话)?[,、]?(?:不要|别|不用)(?:再)?(?:记|留|提|写|存)|(?:别|不要|不要再|别再)(?:把|将)(?:我)?(?:刚刚|刚才|上面|之前|那句|这句|前面|我的话|这件事).{0,12}(?:记成|记到|记下|写成|写进|当成|当作|存成|存进)|(?:别再|不要再)(?:说|提|记)我(?:喜欢|想|爱))/.test(short)
      && !/[?？]|玩笑|别当真|如果|假如|不是|并非/.test(short)) return true;
  }
  const line = directLine(text);
  return !!line && veto(line);
}

// Each object can connect two observations. A medium, action, colour or
// general setting adds texture but cannot connect two unrelated subjects.
const objects = {
  摄影: '胶片 长曝光 微距 光轨 星轨 剪影 夜景 双重曝光',
  音乐: '钢琴 吉他 小提琴 大提琴 口琴 口风琴 架子鼓 卡林巴 拇指琴 八音盒 古筝 尤克里里 黑胶 唱片 风铃',
  美食: '咖啡 拿铁 浓缩 手冲 面包 吐司 可颂 蛋糕 曲奇 布丁 饼干 冰淇淋 巧克力 饺子 汤圆 火锅 拉面 乌龙茶 抹茶 奶茶 果酱',
  星空: '星座 亮星 星星 星图 流星雨 银河 星云 北斗星 北极星 望远镜 月食 日食 极光',
  散步: '骑行 夜跑 徒步 爬山',
  阅读: '书签 旧书 书店 图书馆 绘本 推理小说 科幻小说 诗集 漫画 童话',
  水族: '鱼缸 水草缸 虾缸 水草 沉木 金鱼 斗鱼 孔雀鱼 观赏虾 水母 珊瑚',
  绘画: '水彩 素描 油画 版画 速写 水墨 彩铅 蜡笔',
  游戏: '掌机 街机 存档 手柄 地牢 农场游戏 解谜游戏 音游 像素游戏',
  动画: '定格动画 手绘动画 动画短片',
  电影: '默片 老电影 黑白电影 纪录片 科幻片',
  日常: '月亮 水中月亮 日出 日落 倒影 霓虹 路灯 灯塔 萤火虫 彩虹 雪花 雪人 枫叶 银杏 桂花 樱花 向日葵 荷花 含羞草 苔藓 多肉植物 薄荷 罗勒 盆栽 仙人掌 蝴蝶 蜻蜓 海鸥 企鹅 松鼠 麻雀 海浪 贝壳 石子 鹅卵石 风筝 纸船 纸鹤 折纸 拼图 积木 陶泥 陶瓷 毛线 围巾 刺绣 橡皮章 邮票 明信片 冰箱贴 钢笔 墨水 印章 车票 日历 钥匙扣 风车 雨伞 雨靴 售货机 收音机 打字机 老钟 怀表 计时器 番茄 地铁 列车 电车 公交车 缆车 车窗 站台 瓷碗 猫碗 玻璃杯 茶壶 茶杯 马克杯 灯笼 纸箱 纸袋 猫爪印',
};
const features = {
  摄影: '拍照 抓拍 错过抓拍 胶卷 光圈 快门 对焦 逆光 构图 镜头',
  音乐: '音调 和弦 琶音 和声 旋律 节拍 琴弦 琴键 前奏 副歌 乐谱',
  美食: '烘焙 拉花 发酵 揉面 奶泡 面团 烤箱',
  星空: '观星 星空',
  散步: '散步 跑步 旅行',
  阅读: '阅读 小说 书页 页缝 书脊 封面 扉页 批注',
  水族: '养鱼 缸底 缸壁 白沙',
  绘画: '画画 插画 涂鸦 画笔 线稿 颜料 晕染 留白',
  游戏: '游戏 像素 联机 通关 副本 捏脸',
  动画: '动画 番剧 追番',
  电影: '电影 影院',
  日常: '复古 生锈 旧物 按钮 发亮 逐格移动 猫咪 躲藏 脚印 尾巴 胡须 耳朵 肉垫 开饭 响铃 添水 清脆 雨滴 雨声 雨天 雨后 水洼 水面 倒映 涟漪 水珠 雾气 云朵 晚霞 阳光 星光 灯光 树影 影子 落叶 花瓣 气泡 泡沫 香气 焦糖 奶油 蜂蜜 柠檬 橙皮 草莓 桂皮 海盐 酸味 甜味 透明 玻璃 木质 金属 陶制 贝壳纹 条纹 圆形 心形 星形 橘色 蓝色 浅蓝 深蓝 红色 粉色 绿色 紫色 黄色 金色 银色 白色 黑色 黑白 彩色 河边 海边 山顶 公园 小路 阳台 窗台 厨房 高架 末班 首班 车厢 站牌 片头 片尾 片尾曲 分镜 转场 长镜头 字幕 配乐 光影 踩碎 敲击 录音 收集 难记 记牢 编织 雕刻 种植 发芽 开花 浇水 翻页 绘制 慢放 倒放',
};

// Aliases map to constant labels, never a capture from the message.
const aliases = {
  拍照: /拍摄|拍照|拍下|拍到|拍了|拍过|拍(?=月|日|猫|夜|花|水|雨|雪|星|路|海|鸟|风景|晚霞|倒影)/,
  错过抓拍: /没来得及拍|没能拍到|错过抓拍/, 水中月亮: /(?:水中|水里|水面|水洼里|湖里|河里)的?月[亮影]/,
  月亮: /月亮|月球|月色/, 日落: /日落|落日|夕阳/, 倒影: /倒影|倒映|水中的影子|水里的影子/,
  雨天: /下雨|雨中|雨天|雨夜/, 水洼: /水洼|积水|水坑/, 霓虹: /霓虹|霓虹灯/,
  掌机: /掌机|手持游戏机/, 存档: /存档|读档/, 逐格移动: /逐格移动|逐格走|一格一格|一格格|格子步/,
  售货机: /售货机|贩卖机|售卖机/, 按钮: /按钮|按键/, 发亮: /发亮|亮着|发光|亮起|(?<!月|漂)亮了|闪烁/,
  生锈: /锈迹|生锈|锈掉|锈斑/, 旧物: /旧物|旧东西|旧玩意|老物件/, 复古: /复古|怀旧/,
  列车: /列车|火车|动车/, 车窗: /车窗|车厢的?窗/, 橘色: /橙色|橘色|橘黄|橙黄/,
  计时器: /计时器|定时器/, 番茄: /番茄|西红柿/, 响铃: /响铃|铃响|响起来|叮铃|叮当|响了|拨响/,
  开饭: /开饭|饭好了|吃饭|饭点/, 猫咪: /猫咪|小猫|猫猫|猫(?!碗|爪|眼|粮)/, 猫爪印: /猫爪印|猫的?脚印|猫爪/,
  敲击: /敲击|轻敲|敲响|敲/, 添水: /添水|加水|装水|倒水|注水/, 音调: /音调|音高|音阶|变调/,
  录音: /录音|录了|录下|录过/, 瓷碗: /瓷碗|陶碗/, 亮星: /亮星|明亮的星|星点|星群/,
  难记: /难记|记不住|记混/, 记牢: /记牢|记得牢/, 收集: /收集|搜集|收藏|攒了/,
  阅读: /阅读|读书|看书/, 书页: /书页|页边|页角/, 绘制: /手绘|自己画|(?<!动|漫|插|图|油|国|版)画[了的]/,
  水草缸: /水草缸|草缸/, 动画: /动画|动漫/, 电影: /电影|影片/, 散步: /散步|散散步|遛弯/,
  种植: /种植|种了|种着|栽种/, 画画: /画画|绘画/, 躲藏: /躲藏|躲在|藏在|藏进/,
};

const terms = new Map();
const anchors = new Set();
for (const table of [objects, features]) {
  for (const [topic, list] of Object.entries(table)) {
    for (const label of list.split(' ')) {
      terms.set(label, { topic, pattern: aliases[label] || new RegExp(label) });
      if (table === objects) anchors.add(label);
    }
  }
}

// For checking an already-filtered candidate against a known label. The
// matching span is for local comparison only, never for the stored clue.
export function wishDetailMatch(label, text) {
  if (typeof text !== 'string' || text.length > 240) return '';
  return terms.get(label)?.pattern.exec(text)?.[0] || '';
}

const places = new Set(['河边', '公园', '海边', '小路', '山顶']);
const media = new Set(['夜景', '剪影', '微距', '胶片', '双重曝光', '长曝光', ...objects.绘画.split(' ')]);
const background = new Set(['雨天', '收集', '拍照', '阅读', '绘制', '画画', '游戏', '电影', '动画']);
const generic = new Set(['拍照', '画画', '收集', '阅读', '散步', '游戏', '电影', '动画', '小说', '番剧']);

function topicOf(words) {
  if (words.length < 2 || !(words.some(w => anchors.has(w)) || words.includes('按钮') && words.includes('旧物')
    || words.some(w => places.has(w)) && words.some(w => terms.get(w)?.topic === '散步'))) return '';
  const topics = new Set(words.map(w => terms.get(w)?.topic));
  topics.delete('日常');
  return topics.size === 0 ? '日常' : topics.size === 1 ? [...topics][0] || '' : '';
}

const context = /^(?:我|居然|绕|[早午晚]?饭后|又|真|好|喜欢|最爱|爱看|想|在|给|看|拍|听|玩|读|画|做|种|练|养|学|收集|发现|每次|每当|每天|它|这|那|刚|总是|常常|终于|原来|雨天|雨后|下雨|早晨|傍晚|周围|沿|用|从|把|去|有|才|正|对|偶然|特别|一到)/;
const negative = /不|没|未|(?<!特)别|讨厌|厌恶|无聊|懒得|烦死|后悔|放弃|反感|无意|毫无|暂时|算了|算啦|拒绝|取消/;

export function extractWishClue(text) {
  const line = directLine(text);
  const compact = line.replace(/[,。!~、]/g, '');
  if (!line || operations.test(compact) || personal.test(compact) || delegated.test(compact) || veto(line)
    || /街|路|巷|胡同|大道|村|县|省|市|区|镇|广场|弄堂/.test(line.replace(/绕远路|绕路|走路|路灯|路边|回家路上|的路上|马路|小路|公路|铁路|路过|街机|街头|街景|街边|小巷|超市|城市|夜市|景区|区别/g, ''))
    || negative.test(line.replace(/不同(?!意)|舍不得|记不住|不够用|没来得及拍|没能拍到/g, ''))) return null;

  const found = [];
  for (const [label, { pattern }] of terms) {
    const m = pattern.exec(line);
    if (m) found.push({ label, start: m.index, end: m.index + m[0].length });
  }
  const opening = line.replace(timeLead, '').replace(/^,/, '');
  if (!context.test(opening) && !found.some(m => m.start === line.length - opening.length)) return null;
  // Prefer longer expressions at overlapping spans, then concrete objects.
  const distinct = found.filter((m, i) => !found.some((n, j) => n.start <= m.start && n.end >= m.end
    && (n.start < m.start || n.end > m.end || j < i)));
  const fullTopic = topicOf(distinct.map(m => m.label));
  if (distinct.length > 12 || !fullTopic) return null;
  distinct.sort((a, b) => Number(background.has(a.label)) - Number(background.has(b.label)));
  const selected = distinct.slice(0, 4).sort((a, b) => a.start - b.start);
  const words = selected.map(m => m.label);
  const topic = topicOf(words);
  const detail = words.join('、');
  return topic === fullTopic && detail.length <= 38 ? { topic, detail } : null;
}

function readClue(clue) {
  if (!clue || typeof clue.detail !== 'string' || clue.detail.length > 38) return null;
  const words = clue.detail.split('、');
  return words.length <= 4 && words.every(w => terms.has(w)) && new Set(words).size === words.length
    && clue.topic && topicOf(words) === clue.topic ? words : null;
}

// Close relationships need concrete evidence on both sides. Neither a
// common category nor a repeated medium or colour is sufficient.
const related = [
  ['倒影 水中月亮', '倒影 水中月亮'],
  ['星座 亮星 星图 星星', '星座 亮星 星图 星星'],
  ['掌机 街机 像素 像素游戏', '存档', '像素 像素游戏', '逐格移动 像素'],
  ['瓷碗 猫碗 玻璃杯 茶杯 马克杯', '瓷碗 猫碗 玻璃杯 茶杯 马克杯', '敲击 音调 录音', '敲击 音调 录音'],
  ['地铁 列车 电车 公交车 缆车', '车窗', '高架 末班 站台 灯笼 灯光', '橘色 蓝色 红色 灯光 雨滴 阳光 倒影'],
  ['售货机 收音机 打字机 计时器 街机', '按钮', '生锈 复古 旧物', '旧物 生锈 复古'],
].map(row => row.map(list => list.split(' ')));

function connected(a, b) {
  return related.some(([left, right, extraLeft, extraRight]) =>
    left.some(w => a.includes(w)) && right.some(w => b.includes(w))
    && (!extraLeft || extraLeft.some(w => a.includes(w)))
    && (!extraRight || extraRight.some(w => b.includes(w))));
}

export function matchWishClues(earlier, later) {
  const a = readClue(earlier), b = readClue(later);
  if (!a || !b || !b.some(w => !a.includes(w) && !generic.has(w))) return '';
  if (earlier.topic !== later.topic && earlier.topic !== '日常' && later.topic !== '日常') return '';
  const common = a.filter(w => b.includes(w));
  const subject = w => anchors.has(w) && !media.has(w);
  const sameObject = common.some(subject)
    || common.some(w => media.has(w)) && !a.some(subject) && !b.some(subject)
    || common.some(w => places.has(w)) && common.some(w => terms.get(w)?.topic === '散步');
  if (!sameObject && !connected(a, b) && !connected(b, a)) return '';
  return earlier.topic === '日常' ? later.topic : earlier.topic;
}
