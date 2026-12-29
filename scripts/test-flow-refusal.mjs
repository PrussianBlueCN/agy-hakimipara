// Offline diagnostic strings and MCP envelopes only. No browser or provider calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { refusal } from '../deploy/flow/refusal.mjs';

function expectCode(code,...errors) {
  assert.deepEqual(refusal(...errors),{ok:false,code});
}

test('flow-mcp 2.22 operation_watch diagnostics tolerate retry advice without scanning unrelated fields',()=>{
  const flagged='account_flagged: Flow shows "We noticed some unusual activity" and did not start the job. Flow limits this account for unusual activity. Stop all jobs on this account for some time, for example 30 minutes, before you try again. Do not submit the same request again now.';
  const response=answer=>'request_refused: Flow refused the generation request (http 403). Answer: '+JSON.stringify(answer)+'. Do not submit the same request again before you check the cause.';
  const challenge='recaptcha_blocked: Google Flow blocked the request because of a reCAPTCHA Enterprise error. Do not submit again now. Open Flow in Chrome and check the page.';
  expectCode('account_flagged',flagged);
  expectCode('account_flagged',response({error:{message:'PUBLIC_ERROR_UNUSUAL_ACTIVITY'}}));
  expectCode('verification_required',challenge);
  expectCode('verification_required','verification_required');
  expectCode('moderation_blocked',response({error:{message:'PUBLIC_ERROR_UNSAFE_PROMPT'}}));
  assert.equal(refusal(response({error:{message:'unknown'},prompt:'account_flagged',token:'verification_required'})),undefined);
});

test('RPC 7 requires the public code in a denied status, not in an unrelated record',()=>{
  const header="request_refused: Flow refused the generation request (rpc_status 7). Answer: )]}' 240 ";
  const tail='. Do not submit the same request again before you check the cause.';
  const code='PUBLIC_ERROR_UNUSUAL_ACTIVITY';
  const denied=status=>['wrb.fr','sample',null,null,null,[7,status]];
  const signal=JSON.stringify([denied([null,[code]])]);
  expectCode('account_flagged',header+signal+tail);
  expectCode('account_flagged',header+'[["di",1]] 123 '+signal+tail);
  expectCode('account_flagged',header+JSON.stringify([denied({reason:code})])+tail);
  expectCode('account_flagged',new Error(header+JSON.stringify([denied([[[[null,[[code]]]]]])])+tail));
  expectCode('account_flagged',header+JSON.stringify([denied('PERMISSION_DENIED: '+code)])+tail);
  expectCode('account_flagged',header+JSON.stringify([denied(JSON.stringify({details:[{reason:code}]}))])+tail);
  expectCode('verification_required',header+signal.slice(0,-4)+tail);
  for(const rows of [
    [denied('permission denied')],[denied({prompt:code})],
    [['wrb.fr','unrelated','ok',null,null,[7,code]],denied(null)],
    [['wrb.fr','unrelated',null,null,null,[8,code]],denied(null)],
  ]) expectCode('outcome_unknown',header+JSON.stringify(rows)+tail);
});

test('Truncated MCP errors preserve only confirmed diagnostic fields',()=>{
  const prefix='request_refused: Flow refused the generation request (http 403). Answer: ';
  const flagged='PUBLIC_ERROR_UNUSUAL_ACTIVITY';
  expectCode('account_flagged',prefix+JSON.stringify({error:{message:flagged}})+'. Do not sub');
  expectCode('account_flagged',prefix+'{"error":{"code":403,"reason":"'+flagged+'","text":"...');
  expectCode('account_flagged','{"status":"'+flagged+'","prompt":"...');
  for (const payload of [
    '{"error":{"reason":"PUBLIC_ERROR_UNUSUAL_ACTIV',
    '{"prompt":"We noticed some unusual activity',
    '{"asset":{"status":"'+flagged+'","file":"...',
    '{"token":"verification_required","message":"...',
  ]) expectCode('outcome_unknown',prefix+payload);
});

test('Flow account warnings survive generation_refused and RPC envelopes',()=>{
  for (const error of [
    'generation_refused: We noticed some unusual activity',
    'generation_refused: We noticed some unusual activity. Please try again later.',
    'request_refused: PUBLIC_ERROR_UNUSUAL_ACTIVITY (http 429)',
    'account_flagged','ACCOUNT_RESTRICTED','account_suspended','unusual activity',
    'Unusual activity detected','检测到异常活动','账号受限',
    {code:'PUBLIC_ERROR_UNUSUAL_ACTIVITY'},
    {error:{details:[{reason:'PUBLIC_ERROR_UNUSUAL_ACTIVITY'}]}},
    {cause:new Error('We detected unusual activity from your account')},
    new Error(JSON.stringify({error:{message:'generation_refused: We noticed some unusual activity'}})),
    Object.assign(new Error('request_refused: limit (http 429)'),{code:'account_flagged'}),
  ]) expectCode('account_flagged',error);
});

test('Explicit human interaction is a distinct hard stop, not an account verdict',()=>{
  for (const error of [
    'verification_required','challenge_required','PUBLIC_ERROR_CAPTCHA_REQUIRED',
    'generation_refused: Please complete the reCAPTCHA challenge to continue',
    'Captcha verification required','Please verify you are human',
    "Verify you're not a robot","Verify it’s you",'Please enter the verification code',
    '请输入验证码','请在浏览器中完成人机验证','需要交互验证',
    {status:'verification_required'},{error:{reason:'HUMAN_VERIFICATION_REQUIRED'}},
  ]) expectCode('verification_required',error);
});

test('Ambiguous, negated or technical challenge errors never authorize another provider',()=>{
  for (const error of [
    'captcha','verify your account?','challenge','challenge timed out',
    'Unable to load recaptcha.js','reCAPTCHA service timeout','reCAPTCHA execution failed',
    'generation_refused: captcha service timeout','PUBLIC_ERROR_RECAPTCHA_FAILED',
    'request_refused: captcha (http 429)','No unusual activity was detected',
    'not account restricted','captcha is not required','verification not required',
    'account_flagged: false','verification_required: 0','account_flagged: no unusual activity detected',
    'sample: account_flagged','Example: We noticed some unusual activity',
    'captcha_required: script loading failed','captcha already solved',
    '未发现异常活动','无需验证码','验证码加载超时','是否需要验证？',
  ]) expectCode('outcome_unknown',error);
});

test('Existing safety and general refusal decisions remain terminal',()=>{
  for(const error of [
    'generation_refused: This generation might violate our policies',
    'request_refused: PROHIBITED_CONTENT (http 429)','PUBLIC_ERROR_UNSAFE_PROMPT',
    'safety filter','SAFETY','content_policy_violation','image_safety',
    'responsible_ai_violation','安全审核拦截','违反内容政策',
    {type:'moderation_blocked'},{reason:'PROHIBITED_CONTENT'},
  ]) expectCode('moderation_blocked',error);
  expectCode('generation_refused','generation_refused');
  expectCode('moderation_blocked','generation_refused','HTTP 429','SAFETY');
  expectCode('account_flagged','generation_refused','captcha_required',{code:'account_flagged'});
  expectCode('account_flagged','Unable to load recaptcha.js',{code:'account_flagged'});
});

test('Only known diagnostic fields are inspected and result codes do not echo error data',()=>{
  let accessed=false;
  const trap=()=>{ accessed=true; throw new Error('sensitive fields should never be read'); };
  const error={code:'HTTP_429',toString:trap,toJSON:trap};
  for(const key of ['message','prompt','asset','source_url','resource_uri','credential','token','cookies','raw']) {
    Object.defineProperty(error,key,{get:trap,enumerable:true});
  }
  assert.equal(refusal(error),undefined);
  assert.equal(accessed,false);
  const secret={prompt:'account_flagged',source_url:'https://example.invalid/captcha',
    asset:{reason:'unusual activity'},credential:{message:'captcha_required'}};
  assert.equal(refusal(secret),undefined);
  assert.equal(refusal(new Error(JSON.stringify(secret))),undefined);
  expectCode('verification_required',{...secret,message:'Please complete the captcha'});
  const cycle={reason:'generation_refused'};
  cycle.cause=cycle;
  expectCode('generation_refused',cycle);
});

test('Non-refusal diagnostics defer to the existing per-phase retry and quota policy',()=>{
  for(const error of [null,undefined,'','flow_timeout',Error('flow_timeout'),'HTTP 429',
    'request_refused: limit (http 429)','outcome_unknown: Timed out waiting for Flow',
    'model_not_found: nb3','Failed to configure Flow generation UI: model_ambiguous',
    'Failed to find an enabled Create or Generate button in the Flow UI: credit_quota_exceeded',
  ]) assert.equal(refusal(error),undefined);
});
