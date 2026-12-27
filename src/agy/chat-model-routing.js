// The two AGY providers have separate catalogs, even when both use Gemini.
export const GEMINI_SETTINGS = '{"modelProvider":"gemini"}';
export const HELIUM_LOW = 'gemini-helium-low';
// AGY uses the label as the CLI model ID. This overlay is scoped to one API
// process, never written to the user's settings or passed to account turns.
export const HELIUM_LOW_SETTINGS = JSON.stringify({
  modelProvider: 'gemini',
  customModelsConfig: {
    customModels: {
      [HELIUM_LOW]: {
        modelName: 'gemini-helium',
        label: HELIUM_LOW,
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        thinkingLevel: 'low',
      },
    },
  },
});
const suffix = /-(low|medium|high|xhigh|max)$/i;

export function splitChoice(model, effort) {
  const id = String(model || '').trim();
  const tail = id.match(suffix);
  return { base: id.replace(suffix, ''), effort: tail?.[1].toLowerCase() || effort || '' };
}

// A provider may advertise one ID per effort or a bare ID accepting --effort.
// Unknown catalog (probe failed) means try the requested ID, never guess a different family.
function resolveChoice(models, model, effort) {
  if (!models) return model;
  const choice = splitChoice(model, effort);
  const match = id => models.find(m => m.id.toLowerCase() === id.toLowerCase())?.id;
  return match(choice.base + '-' + choice.effort) || match(choice.base) || '';
}

function isHeliumLow(model, effort) {
  const choice = splitChoice(model, effort);
  return choice.base.toLowerCase() === 'gemini-helium' && choice.effort === 'low';
}

export function needsHeliumLowProbe(models, model, effort) {
  return Boolean(models?.length && isHeliumLow(model, effort) && !resolveChoice(models, model, effort));
}

export function rejectionKey(channel, model, effort) {
  const choice = splitChoice(model, effort);
  return JSON.stringify([channel, choice.base, choice.effort]);
}

export function chatRoute(status, catalogs, model, effort, rejected = new Set()) {
  const apiChoice = status.model || model; // explicit override in legacy configurations
  const account = resolveChoice(catalogs.account, model, effort);
  // A failed native API probe cannot establish a usable alias. Prefer the
  // confirmed subscription model until discovery recovers.
  const preferKnown = catalogs.api === null && catalogs.account && account && status.accountReady
    && isHeliumLow(apiChoice, effort);
  const api = !preferKnown && /^gemini-/i.test(apiChoice) ? resolveChoice(catalogs.api, apiChoice, effort) : '';
  const targets = { api, account };
  const available = channel => targets[channel] && !rejected.has(rejectionKey(
    channel, targets[channel], splitChoice(channel === 'api' ? apiChoice : model, effort).effort,
  ));
  const order = status.policy.startsWith('account') ? ['account', 'api'] : ['api', 'account'];
  const ready = { account: status.accountReady, api: status.apiReady };
  const next = order.find(channel => ready[channel] && available(channel)) || '';
  const channels = order.filter(channel => catalogs[channel] && available(channel));
  const modelBlocked = Boolean(status.next && !next);
  const unverified = order.filter(c => (c !== 'api' || status.hasKey) && !catalogs[c] && available(c));
  return { next, targets, channels, modelBlocked, unverified };
}

export function mergeChatCatalogs(catalogs, status, rejected) {
  const merged = new Map();
  for (const item of [...(catalogs.account || []), ...(catalogs.api || [])]) {
    if (merged.has(item.id)) continue;
    const { channels, next, unverified } = chatRoute(status, catalogs, item.id, '', rejected);
    merged.set(item.id, { ...item, channels, next, unverified });
  }
  return [...merged.values()];
}

// The panel posts family and effort separately. Older clients may still send a variant ID.
export function canonicalChoice(models, model, effort) {
  const { base } = splitChoice(model);
  const id = resolveChoice(models, base, effort);
  return id || (model.match(suffix) && effort && effort !== 'none' ? base + '-' + effort : model);
}

export function isModelSelectionError(message) {
  return /invalid model selection|unknown model\b|\bmodel\b[^\n]{0,180}?(?:not recognized|not found|not available|not supported|unsupported)|models\/[\w.-]+ is not found/i.test(message);
}
