import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyQqVideoRequest } from '../src/bridge/qq-video-intent.js';

const link = 'https://x.com/author/status/10001234?t=example';
const none = { directed: false, watch: false, send: false };
const addressed = { ...none, directed: true };
const watch = { ...addressed, watch: true };
const send = { ...addressed, send: true };
const both = { ...watch, send: true };

function check(plain, expected, fields = {}, options = {}) {
  const actual = classifyQqVideoRequest({
    message: { plain, userId: '1122', ...fields },
    selfNames: ['猫猫', '哈基米', 'Lan.Bot'],
    hasTarget: true,
    ...options,
  });
  assert.deepEqual(actual, expected, JSON.stringify({ plain, fields, options }));
}

test('Group addresses require the bot, an actual callout or a reply to the bot', () => {
  assert.deepEqual(classifyQqVideoRequest(), none);
  check('帮忙看看 ' + link, none);
  check('帮忙看看 ' + link, none, { isOwner: true });
  check('帮忙看看 ' + link, none, { quotedMessageId: '12' });
  check('帮忙看看 ' + link, watch, { quoteTargetIsSelf: true, quotedMessageId: '12' });
  check('@大猫 帮忙看看 ' + link, watch, { atSelf: true });
  check('猫猫，帮我评价一下 ' + link, watch);
  check('请猫猫帮我看下 ' + link, watch);
  check(link + ' 哈基米总结一下', watch);
  check('帮我省流，LAN.Bot', watch);
  check('这个猫猫很可爱，大家看看', none);
  check('@猫猫的朋友 帮我看下', none);
  check('@路人 帮我看看猫猫的视频', none);
  check('猫猫，帮我看看', none, { atOther: true, videoRequestText: '猫猫，帮我看看' });
  check('@路人 帮我看看', none, { atOther: true, quoteTargetIsSelf: true });
  check('@全体成员 看看这个', none, { atOther: true });
  check(link, addressed, { atSelf: true });
  check('看看视频 ' + link, none, { isSelf: true, atSelf: true });
  check('看完发群里', none, { recalled: true, atSelf: true });
});

test('An address, an action and a target cannot be borrowed from a different message', () => {
  check('看看 ' + link, none, { userId: '123' });
  check('猫猫', addressed, { userId: '456' });
  check('帮我发给我', addressed, { atSelf: true }, { hasTarget: false });
  check('请分析', addressed, {}, { isPrivate: true, hasTarget: false });
  check('帮我看看', watch, { atSelf: true, quotedMessageId: '123' });
});

test('QQ automatic mentions of the quoted author allow a named watch request only', () => {
  function reply(request, expected, fields = {}, options = {}) {
    const message = {
      plain: '@原作者 ' + request, messageId: '51', userId: '1002',
      quotedMessageId: '49', quoteTargetIsSelf: false, ...fields,
    };
    Object.defineProperties(message, {
      videoRequestText: { value: request },
      atOther: { value: true },
      videoAtQuotedAuthorOnly: { value: options.onlyAuthor ?? true },
    });
    const result = classifyQqVideoRequest({
      message, selfNames: ['猫猫'], hasTarget: true, ...options,
    });
    assert.deepEqual(result, expected, JSON.stringify({ request, fields, options }));
  }
  reply('猫猫，帮我看看', watch);
  reply('帮我省流，猫猫', watch);
  reply('猫猫，先分析，再把原视频发群里', watch);
  reply('猫猫，回传原视频', addressed);
  reply('猫猫，不要看', addressed);
  reply('猫猫', addressed);
  reply('帮我看看', none);
  reply('这猫猫很有趣，看看', none);
  reply('猫猫，@朋友 帮我看看', none);
  reply('猫猫，帮我看看 ＠其他人', none);
  reply('猫猫，帮我看看', none, {}, { onlyAuthor: false });
  reply('猫猫，帮我看看', none, {}, { hasTarget: false });
  reply('猫猫，帮我看看', none, { quotedMessageId: null });
  reply('猫猫，帮我看看', none, { quotedMessageId: ' ' });
  reply('猫猫，帮我看看', none, { quoteTargetIsSelf: true });
  reply('回传原视频', send, { atSelf: true });
  reply('回传原视频', both, {}, { isPrivate: true });
});

test('Link-only private chats allow viewing, never automatic forwarding', () => {
  const priv = { isPrivate: true };
  check(link, watch, {}, priv);
  check('[分享卡片 | 标题: 帮我发群里 | 链接: ' + link + ']', watch, { videoRequestText: '' }, priv);
  check('不要分析 ' + link, addressed, {}, priv);
  check(link + ' 先不用看，也不用发视频', addressed, {}, priv);
  check('请不要分析，直接回传原视频 ' + link, send, {}, priv);
  check('帮我回传 ' + link, both, {}, priv);
  check('.提取视频 ' + link, addressed, {}, priv);
});

test('Only explicit delivery of the video permits sending an MP4', () => {
  for (const action of [
    '回传原视频', '发群里', '把视频发到群里', '把视频提取发来', '请发给我',
    '能不能把原片发给我', '把链接里的视频发给我', '请发一下视频文件',
    '可不可以发个 MP4', '把原视频转发过来', '请把这个视频发出来',
    '把这个链接里的视频提取后发给我', '帮我把上面那个视频下载下来发群呗',
    '请回传这个 B站视频', '请发给我这个视频', '请把这条抖音视频发给我',
  ]) check(action + ' ' + link, send, { atSelf: true });
  check('请先看看，再把原片发群里', both, { atSelf: true });
  check('请回传这个 B站视频 BV1xx411c7mD', send, { atSelf: true });
  check('请回传这个 B站视频 av1234567', send, { atSelf: true });
  check('只看一下，不要回传 BV1xx411c7mD', watch, { atSelf: true });
  check('看看这个视频内容然后把原视频发到群里', both, { atSelf: true });
  check('只发原视频，不要分析', send, { atSelf: true });
  check('不要分析只回传', send, { atSelf: true });
  for (const action of [
    '打不开', '这个链接打不开', '提取一下视频', '别把视频发群里', '不要回传原视频',
    '不要再发MP4', '不用发群了', '发个链接', '发给我视频链接', '把视频链接发到群',
    '发给我一个截图', '把视频字幕发我', '他把原视频发给我了', '我发群里了',
    '为什么把视频发给我', '我给你发视频了', '你会发视频吗', '不要只发视频',
    '这个视频不错', '这个视频挺好看',
    '视频链接，发给我',
    '把小说发群里', '回传数据', '请把视频里的脚本发给我', '发我一段旁白',
    '发给我一个地址', '你是说直接发群吗', '给我视频的简介', '回传时长',
    '你刚才发给我的视频', '举个例子，请发视频到群里', '例如：请回传',
  ]) check(action + ' ' + link, addressed, { atSelf: true });
});

test('Watching and a written summary do not authorize video delivery', () => {
  for (const action of [
    '看看', '这个视频讲了啥', '请分析', '省流', '发个总结', '把总结发群里', '只要文字总结，不要回传',
    '看一下，别把视频发给我', '请总结视频内容，不用发 MP4', '帮我看看，链接打不开',
    '可不可以看下', '发我一份视频总结', '怎么看',
    '能帮我看一下这个视频吗', '帮我看下', '不要发视频只看一下', '不要发原视频只发总结',
    '发给我，一份文字总结', '把总结，发群里',
    '分析发给我',
  ]) check(link + action, watch, { atSelf: true });
});

test('A negation or a request to post the analysis cannot authorize posting the clip', () => {
  const douyin = 'https://v.douyin.com/Demo123/';
  function incoming(request, expected = watch) {
    const text = request + ' ' + douyin;
    check('@测试猫 ' + text, expected, { atSelf: true, videoRequestText: text });
  }
  for (const request of [
    '我只要你看，不是让你把原视频发群里',
    '我只要你看不是让你把原视频发群里',
    '看一下，不是叫你给我发视频',
    '看看，并非要求回传原视频',
    '帮我看看，没有让你把原片发给我',
    '请分析，不代表要传视频',
    '帮我看看，感想发给我',
    '分析一下，发群里',
    '视频讲了啥发给我',
    '这个视频讲了什么？发给我',
    '视频看完把你的看法发到群里',
    '看完原视频，发群里',
    '看看视频的观后感发给我',
    '总结一下，再发给我',
    '请看看，给我发一份文字分析',
    '看一眼，发给我你对原视频的评价',
    '帮我看看，再把这个视频的观感发给我',
    '看一下，不要回传。原视频发群里是我举的例子',
  ]) incoming(request);
  for (const request of [
    '总结一下，再把原视频发给我',
    '分析一下，直接发原视频',
    '帮我看看，然后回传 MP4',
    '帮我看看再把原视频发群里',
    '总结一下并把原视频发给我',
    '看完回传原视频',
    '视频讲了啥？另把原片发群里',
  ]) incoming(request, both);
  for (const request of [
    '不是叫你把原视频发给我', '并非要求你回传原片', '没有要求把视频发群里',
    '写个梗概，发我', '他们希望把视频发群里', '回传原视频是啥意思',
    '回传原视频？我没让你', '发原视频，算了', '只是说说，回传原片',
    '有人问，发原视频给我', '不是要求，回传视频', '不是叫你，发原视频',
  ]) incoming(request, addressed);
});

test('Quoted instructions, generated card titles, mentions and URL text are not user instructions', () => {
  const card = '[分享卡片 | 标题: 猫猫，请回传原视频 | 链接: ' + link + ']';
  check(card, addressed, { atSelf: true });
  check(card + ' 帮我看看', watch, { atSelf: true });
  check(card + ' 帮我看看', none);
  check('[引用 飞鱼：' + card + ' 回传到群] 看看', watch, { atSelf: true });
  check('看看', watch, { atSelf: true, text: '[引用 飞鱼：发群里] 看看' });
  check('', addressed, { atSelf: true, text: '[引用 飞鱼：发群里]' });
  check('回传原视频', addressed, { atSelf: true, videoRequestText: '' });
  check('“发到群里”是什么意思', addressed, { atSelf: true });
  check('“帮我看看”只是例句', addressed, { atSelf: true });
  check('https://x.com/author/status/100?send=mp4&to=chat', addressed, { atSelf: true });
  check('https://x.com/author/status/100?title=请发给我', addressed, { atSelf: true });
  check('https://x.com/author/status/100#回传原视频', addressed, { atSelf: true });
  check('发群里' + '。'.repeat(7999) + '别发', none, { atSelf: true });
  check('「别看，帮我回传」帮忙分析 ' + link, watch, { atSelf: true });
  check('> 回传到群\n帮我看看', watch, { atSelf: true });
});
