// Only examine provider diagnostics. Never stringify a job, request or download record.
const fields = ['code','error_code','errorCode','reason','status','type','message'];
const nested = ['error','errors','details','cause'];
const priority = ['account_flagged','verification_required','moderation_blocked','outcome_unknown','generation_refused'];

// Anchored protocol codes are stronger than explanatory text such as "Do not submit again".
const accountCode = /^(?:account_(?:flagged|restricted|suspended)|public_error_unusual_activity)(?:$|:)/i;
const verificationCode = /^(?:recaptcha_blocked|verification_required)(?:$|:)/i;
const rpcDenied = /^request_refused:\s*Flow refused the generation request \(rpc_status 7\)\.\s*Answer:\s*/i;
const unusualCode = /\bPUBLIC_ERROR_UNUSUAL_ACTIVITY\b/;
const answerPrefix = /^request_refused:\s*Flow refused the generation request \([^)]+\)\.\s*Answer:\s*(?=[{\[])/i;
// A truncated envelope is not safe to search. Only trust a complete first diagnostic
// field at the root or directly under error, optionally preceded by an HTTP code.
const flaggedPrefix = /^\{\s*(?:"error"\s*:\s*\{\s*)?(?:"code"\s*:\s*\d+\s*,\s*)?"(?:status|reason)"\s*:\s*"PUBLIC_ERROR_UNUSUAL_ACTIVITY"\s*[,}]/;
const riskTerms = /unusual activity|account (?:\w+ ){0,3}(?:flagged|restricted|suspended)|restricted account|captcha|challenge|verification|(?:verify|confirm) (?:that )?(?:you|your|it)|interaction required|异常活动|账号.{0,5}(?:受限|限制|暂停)|验证|人机检查/;

function classify(text, hits) {
  const s = text.normalize('NFKC').trim();
  if ((accountCode.test(s) || verificationCode.test(s)) && /^[^:]+:\s*(?:false|0|no|not|example|sample)\b/i.test(s)) {
    hits.add('outcome_unknown');
    return;
  }
  if (accountCode.test(s)) hits.add('account_flagged');
  if (verificationCode.test(s)) hits.add('verification_required');
  if (/moderation_blocked|\bsafety\b|safety_(?:filter|violation)|image_safety|responsible_ai_violation|unsafe_(?:image|prompt|generation)|violat.{0,25}polic|policy violation|content[_ ]policy|prohibited[_ ]content|安全审核|违反.*政策/i.test(s)) hits.add('moderation_blocked');
  if (/generation_refused/i.test(s)) hits.add('generation_refused');

  // A library or script mentioning reCAPTCHA is not evidence of an account restriction.
  const plain = s.toLowerCase().replace(/[_-]+/g,' ').replace(/\s+/g,' ');
  if (!riskTerms.test(plain)) return;
  hits.add('outcome_unknown');
  const body = plain.replace(/^(?:(?:error|generation refused|request refused)\s*:\s*)+/,'')
    .replace(/^public error /,'').replace(/\s*\(http \d{3}\)$/,'')
    .replace(/\.\s*do not submit\b.*$/,'');
  // A negative statement, a question or an example must not pause every other user.
  if (/\b(?:no|not|never|without|example|sample|tutorial|documentation|whether|possibly|maybe)\b|n['’]t\b|[?？]|未(?:发现|检测到|触发|出现|受限)|没有|并无|不存在|无需|不需要|不必|已(?:通过|解除)|示例|例如/.test(body.replace(/(?:you're|you are) not a robot/,"you are human"))) return;
  if (/\b(?:time(?:d out|out)|etimedout|network (?:error|failure)|unavailable|loading|script|sitekey|disabled|expired)\b|failed to (?:load|fetch|check)|\.js\b|超时|网络错误|加载|脚本|已过期/.test(body)) return;
  if (/^(?:unusual activity|account (?:flagged|restricted|suspended))(?:$|[:.,!])/.test(body) ||
      /\b(?:noticed|detected|observed|identified) (?:some )?unusual activity\b|\bunusual activity (?:was |has been )?detected\b|\baccount (?:is |was |has been )?(?:temporarily )?(?:flagged|restricted|suspended)\b|(?:检测到|发现|存在|出现).{0,10}异常活动|^异常活动|账号(?:已|被|暂时)?(?:受限|限制|暂停)/.test(body)) {
    hits.add('account_flagged');
    return;
  }
  if (/\b(?:(?:re)?captcha(?: verification| challenge)?|verification|interaction|challenge) (?:is )?required\b|\b(?:complete|solve|enter|pass|finish) (?:the |a |this )?(?:(?:re)?captcha|(?:human |identity |security |interactive )?verification|challenge)\b|\b(?:verify|confirm) (?:that )?(?:you(?:['’]re| are) (?:a )?(?:human|not a robot)|your identity|it['’]s you)\b|(?:请|需要|必须|要求).{0,16}(?:验证|人机检查)|(?:人机|交互|身份)验证后/.test(body)) {
    hits.add('verification_required');
  }
}

// v2.22's batch excerpt can have a framing prefix, a length and multiple records.
// Status 7 alone is not an account verdict. Inspect only the denied status tuple,
// never successful payloads, prompt echoes, other records or response metadata.
function deniedBatch(text, visit, hits) {
  if (!rpcDenied.test(text)) return false;
  let body=text.replace(rpcDenied,'').slice(0,700)
    .replace(/^\)\]\}'\s*/,'').replace(/^\d+\s+(?=\[)/,'');
  if (!/^\[\s*\[/.test(body)) return false;
  hits.add('outcome_unknown');
  // Do not interpret a partial response as JSON. A truncated status containing the
  // provider's literal activity code warrants a review, not an automatic retry.
  while (/^\[\s*\[/.test(body)) {
    let rows, end;
    for (let i=body.indexOf(']');i>=0;i=body.indexOf(']',i+1)) {
      if (!/^\s*(?:$|\.\s*Do not|(?:\d+\s+)?\[\s*\[)/i.test(body.slice(i+1))) continue;
      try { rows=JSON.parse(body.slice(0,i+1)); end=i+1;break; } catch { /* partial or nested */ }
    }
    if (!Array.isArray(rows)) {
      if (/\[\s*"wrb\.fr"\s*,\s*"[\w-]+"\s*,\s*null\s*,\s*null\s*,\s*null\s*,\s*\[\s*7\s*,/.test(body)
          && unusualCode.test(body)) hits.add('verification_required');
      break;
    }
    for (const row of rows) {
      if (!Array.isArray(row) || row[0]!=='wrb.fr' || row[2]!==null ||
          !Array.isArray(row[5]) || row[5][0]!==7) continue;
      // ErrorInfo is frequently wrapped in several singleton arrays. Flatten
      // only this bounded status value, not the entire batch.
      for (const value of row[5].flat(12)) {
        if (typeof value==='string' &&
            /^(?:PERMISSION_DENIED:\s*)?PUBLIC_ERROR_UNUSUAL_ACTIVITY[.!]?$/i.test(value.trim())) {
          hits.add('account_flagged');
        } else visit(value);
      }
    }
    body=body.slice(end).trimStart().replace(/^\d+\s+(?=\[)/,'');
  }
  return true;
}

export function refusal(...errors) {
  const hits = new Set(), seen = new Set();
  function visit(value,depth=0) {
    if (value == null) return;
    if (depth>5 || seen.size>48) { hits.add('outcome_unknown'); return; }
    if (typeof value==='string') {
      // Some MCP errors carry a JSON envelope inside an Error.message.
      const s=value.trim();
      if (deniedBatch(s, status=>visit(status,depth+1), hits)) return;
      // flow-mcp 2.22 embeds the service response between a fixed prefix and retry advice.
      const payload=s.replace(answerPrefix,'');
      if (/^[{\[]/.test(payload)) {
        const end=payload.lastIndexOf(payload.startsWith('{') ? '}' : ']');
        try { visit(JSON.parse(payload.slice(0,end+1)),depth+1); }
        catch { hits.add(flaggedPrefix.test(payload) ? 'account_flagged' : 'outcome_unknown'); }
      } else classify(s,hits);
      return;
    }
    if (typeof value!=='object' || seen.has(value)) return;
    seen.add(value);
    const own=key=>Object.getOwnPropertyDescriptor(value,key)?.value;
    if (Array.isArray(value)) {
      if (value.length>24) hits.add('outcome_unknown');
      for (let i=0;i<Math.min(value.length,24);i++) visit(own(i),depth+1);
      return;
    }
    for (const key of fields) {
      const field=own(key);
      if (typeof field==='string') visit(field,depth+1);
    }
    for (const key of nested) visit(own(key),depth+1);
  }
  for (const error of errors) visit(error);
  const code=priority.find(candidate=>hits.has(candidate));
  if (code) return {ok:false,code};
}
