import {createRequestGate,cancellationError,waitForRequestSlot} from './beta4/request-gate.js';
import {aiHttpError} from './ai-errors.js';
import {waitForCloudJob} from './cloud-jobs.js';
const ROUTE_KEY_PREFIX = 'luoxian_v31_ai_route:';
const SETTINGS_KEY = 'luoxian_v31_ai_settings_v2';
const STICKY_MS = 30 * 60 * 1000;

export const V31_PROVIDER_DEFAULTS = {
  local: { label: '本地 AI · Qwen', model: 'local' },
  groq: { label: 'Groq', model: 'qwen/qwen3.8-27b' },
  gemini: { label: 'Google Gemini', model: 'gemini-3.8-flash' },
  tokenharbor: { label: 'Token Harbor', model: 'qwen3.8-max' },
  openai: { label: 'OpenAI', model: 'gpt-4.1-mini' },
  openrouter: { label: 'OpenRouter', model: '' },
  mistral: { label: 'Mistral', model: 'mistral-small-latest' },
  siliconflow: { label: 'SiliconFlow', model: 'Qwen/Qwen2.5-7B-Instruct' },
  custom: { label: '自定义 OpenAI-Compatible', model: '' }
};

const clean = (value, max = 240) => String(value ?? '').trim().slice(0, max);
const now = () => Date.now();

function defaultSettings() {
  return {
    mode: 'groq',
    preferred: 'groq',
    models: Object.fromEntries(Object.entries(V31_PROVIDER_DEFAULTS).map(([id, p]) => [id, p.model])),
    customBaseUrl: ''
  };
}

export function loadV31AiSettings(storage = globalThis.localStorage) {
  const base = defaultSettings();
  try {
    const saved = JSON.parse(storage?.getItem(SETTINGS_KEY) || '{}');
    if (saved && typeof saved === 'object') {
      if (V31_PROVIDER_DEFAULTS[saved.preferred]) base.preferred = saved.preferred;
      if (['auto-stable','hybrid-assist','local',...Object.keys(V31_PROVIDER_DEFAULTS).filter(id => id !== 'local')].includes(saved.mode)) {
        // Beta v1 Living World migrates the old auto route into a single fixed provider.
        // Narrative voice must stay consistent across turns; failures retry the same provider.
        base.mode = saved.mode === 'auto-stable' ? (base.preferred || 'groq') : saved.mode;
      }
      if (saved.models && typeof saved.models === 'object') {
        for (const id of Object.keys(base.models)) {
          if (typeof saved.models[id] === 'string') base.models[id] = clean(saved.models[id], 180);
        }
      }
      if (typeof saved.customBaseUrl === 'string') base.customBaseUrl = clean(saved.customBaseUrl, 400);
    }
  } catch {}
  return base;
}

export function saveV31AiSettings(settings, storage = globalThis.localStorage) {
  const current = loadV31AiSettings(storage);
  const next = {
    ...current,
    ...settings,
    models: { ...current.models, ...(settings?.models || {}) }
  };
  storage?.setItem(SETTINGS_KEY, JSON.stringify(next));
  return next;
}

function isRetryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

async function waitForNativeResponse(task, signal) {
  let onAbort;
  const interrupted = new Promise((_,reject) => {
    onAbort=()=>reject(cancellationError(signal));
    signal.addEventListener('abort',onAbort,{once:true});
  });
  try { return await Promise.race([task,interrupted]); }
  finally { signal.removeEventListener('abort',onAbort); }
}

async function jsonFetch(fetchImpl, path, options = {}) {
  const timeout=AbortSignal.timeout(path==='/api/ai/generate'?180000:path.endsWith('/generate')?90000:15000);
  const signal=options.signal?AbortSignal.any([options.signal,timeout]):timeout;
  if(signal.aborted)throw cancellationError(signal);
  let response;
  try {
  if(globalThis.lxNative&&typeof globalThis.nativeAction==='function'&&path.startsWith('/api/ai/cloud/')){
    const result=await waitForNativeResponse(globalThis.nativeAction('cloud-request',{path,body:options.body||null}),signal);
    response=new Response(result.body,{status:result.status,headers:{'Content-Type':'application/json'}});
  }else response = await fetchImpl(path, {
    cache: 'no-store',
    ...options,
    signal,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
  });
  }catch(error){if(signal.aborted)throw cancellationError(signal);throw Object.assign(new Error('无法连接 AI 服务，请检查网络；输入和世界保持原样。'),{code:'AI_NETWORK_FAILED'});}
  const data = await response.json().catch(() => ({}));
  if(signal.aborted)throw cancellationError(signal);
  if (!response.ok) {
    const error=aiHttpError(response,data,true);
    if(path.includes('/jobs/')&&(data.terminalJob===true||data.code==='AI_JOB_NOT_FOUND'))Object.assign(error,{terminalJob:true});
    throw error;
  }
  if(response.status===202&&data.jobId&&!path.includes('/jobs/')){options.onQueued?.(data);return waitForCloudJob({job:data,signal:options.signal,
    fetchStatus:id=>jsonFetch(fetchImpl,'/api/ai/cloud/jobs/'+encodeURIComponent(id),{signal:options.signal})});
  }
  return data;
}

export function createV31HybridClient({
  fetchImpl = globalThis.fetch?.bind(globalThis),
  storage = globalThis.localStorage,
  clock = now
} = {}) {
  if (!fetchImpl) throw new Error('当前环境没有网络接口。');

  let statusCache = { at: 0, value: null };
  const gate = createRequestGate({clock, interval:()=>{
    if(globalThis.lxCloud)return 0; // The durable provider queue already enforces quotas.
    try{return Math.max(0,Number(JSON.parse(storage?.getItem('luoxian_beta3_settings')||'{}').requestInterval)||0)*1000;}catch{return 0;}
  },report:ms=>globalThis.dispatchEvent?.(new CustomEvent('lx:cooldown',{detail:{ms}}))});

  async function status(force = false, signal) {
    if (!force && statusCache.value && clock() - statusCache.at < 5000) return statusCache.value;
    const [cloud, local] = await Promise.all([
      jsonFetch(fetchImpl, '/api/ai/cloud/status',{signal}).catch(() => ({ configured: {}, providers: [] })),
      jsonFetch(fetchImpl, '/api/ai/status',{signal}).catch(() => ({ ready: false, runtimeInstalled: false, modelInstalled: false, state: 'unavailable' }))
    ]);
    if (signal?.aborted) throw cancellationError(signal);
    statusCache = { at: clock(), value: { cloud, local } };
    return statusCache.value;
  }

  function stickyKey(journeyId) {
    return ROUTE_KEY_PREFIX + clean(journeyId || 'default', 100);
  }

  function loadSticky(journeyId) {
    try {
      const value = JSON.parse(storage?.getItem(stickyKey(journeyId)) || 'null');
      if (!value?.provider || !V31_PROVIDER_DEFAULTS[value.provider]) return null;
      return value;
    } catch { return null; }
  }

  function pin(journeyId, provider, reason = 'selected') {
    const value = { provider, reason, selectedAt: clock(), until: clock() + STICKY_MS };
    try { storage?.setItem(stickyKey(journeyId), JSON.stringify(value)); } catch {}
    return value;
  }

  function candidateOrder(settings, availability, journeyId) {
    const mode = settings.mode || 'local';
    if (mode === 'local') return ['local'];
    if (mode === 'hybrid-assist') {
      const cloud = settings.preferred && settings.preferred !== 'local' ? settings.preferred : 'groq';
      if (settings.forceCloudAssist) return [cloud];
      const sticky = loadSticky(journeyId);
      if (sticky?.provider === cloud && sticky.until > clock()) return [cloud];
      return [ 'local', cloud ];
    }
    if (mode !== 'auto-stable') return [mode];

    // Legacy Auto Stable no longer rotates through providers. Preserve the old
    // preference as ONE fixed cloud route so voice, pacing and character style
    // cannot jump between Groq/Gemini/Local in the middle of a scene.
    const preferred = V31_PROVIDER_DEFAULTS[settings.preferred] && settings.preferred !== 'local'
      ? settings.preferred : 'groq';
    return [preferred];
  }

  async function narrateOnce(settingsInput = {}, context = {}) {
    const persisted = loadV31AiSettings(storage);
    const settings = {
      ...persisted,
      ...settingsInput,
      models: { ...persisted.models, ...(settingsInput.models || {}) }
    };
    const availability = await status(false,context.signal);
    const journeyId = context.journeyId || settings.journeyId || 'default';
    const candidates = candidateOrder(settings, availability, journeyId);
    if (!candidates.length) throw new Error('没有可用的叙事 AI；世界引擎会保留本回合。');
    const messages = Array.isArray(context.messages) ? context.messages.map(m => ({ role: m.role, content: String(m.content || '') })) : [];
    const explicitMaxTokens = Number(context.maxTokens);
    const temperature = Number.isFinite(Number(context.temperature)) ? Number(context.temperature) : 0.72;
    let lastError;

    for (let index = 0; index < candidates.length; index++) {
      const provider = candidates[index];
      const providerDefaultTokens = provider === 'local'
        ? (context.requestType === 'system' ? 192 : context.importance === 'important' ? 1024 : 768)
        : context.requestType === 'system' ? 440
          : context.requestType === 'repair' ? 1200
            : context.importance === 'important' ? 1300 : 1050;
      const outputLimit = context.realityPlan === true ? 4096 : 1500;
      const maxTokens = Math.min(outputLimit, Math.max(64,
        Number.isFinite(explicitMaxTokens) && explicitMaxTokens > 0 ? Math.trunc(explicitMaxTokens) : providerDefaultTokens));
      const model = clean(settings.models?.[provider] ?? V31_PROVIDER_DEFAULTS[provider]?.model, 180);
      if(provider!=='local'&&!model)throw Object.assign(new Error('请在 AI 设置中填写当前服务商的模型名称。'),{code:'AI_MODEL_UNAVAILABLE'});
      if(provider!=='local'&&availability.cloud?.configured?.[provider]===false)throw Object.assign(new Error('请先为当前服务商保存 API Key。'),{code:'AI_NOT_CONFIGURED'});
      // Fixed modes retry the SAME provider once. This prevents voice/style jumping
      // between Groq/Local/other clouds during an ordinary play session.
      const sameProviderAttempts = context.foregroundMs ? 1 : provider==='local'?2:6;
      const outboxKey=provider!=='local'&&context.transactionId?'luoxian_cloud_request:'+context.transactionId:null;
      const readOutbox=()=>{try{return outboxKey&&JSON.parse(storage?.getItem(outboxKey)||'null');}catch{return null;}};
      for (let attempt = 0; attempt < sameProviderAttempts; attempt += 1) {
        try {
          let data;
          if (provider === 'local') {
            const requestedTask = String(context.requestType || 'narrate');
            const localTask = requestedTask === 'system' ? 'system'
              : requestedTask === 'intent' ? 'intent'
              : requestedTask === 'npc' ? 'npc'
              : 'narrate';
            data = await jsonFetch(fetchImpl, '/api/ai/generate', {
              method: 'POST', signal: context.signal,
              body: JSON.stringify({ task: localTask, messages, maxTokens, temperature })
            });
          } else {
            let saved=readOutbox();
            const payload=saved?.payload||{
              provider, model, ...(provider === 'custom' ? { baseUrl: settings.customBaseUrl } : {}),
              messages, maxTokens, temperature,transactionId:context.transactionId
            };
            if(outboxKey&&!saved){saved={payload,createdAt:Date.now()};storage?.setItem(outboxKey,JSON.stringify(saved));}
            const rememberJob=job=>{if(outboxKey)storage?.setItem(outboxKey,JSON.stringify({...saved,job}));};
            if(saved?.job)data=await waitForCloudJob({job:saved.job,signal:context.signal,
              fetchStatus:id=>jsonFetch(fetchImpl,'/api/ai/cloud/jobs/'+encodeURIComponent(id),{signal:context.signal})});
            else
            data = await jsonFetch(fetchImpl, '/api/ai/cloud/generate', {
              method: 'POST', signal: context.signal,
              body:JSON.stringify(payload),onQueued:rememberJob
            });
          }
          if (!data?.text?.trim()) {
            const empty = new Error('AI 返回为空。');
            empty.status = 503;
            throw empty;
          }
          pin(journeyId, provider, settings.forceCloudAssist ? 'cloud-assist' : attempt ? 'same-provider-retry' : (index ? 'hybrid-assist' : 'primary'));
          return data.text;
        } catch (error) {
          lastError = error;
          const queuedJob = error?.code==='AI_TIMEOUT' && !error.terminalJob && readOutbox()?.job;
          if (queuedJob) throw Object.assign(Error('云端已接收此回合，仍在等待结果。'),{
            code:'AI_QUEUE_PENDING',status:202,jobId:queuedJob.jobId
          });
          if (error?.name === 'AbortError') throw error;
          if(error?.terminalJob)throw error;
          const retryable = provider === 'local' || isRetryableStatus(Number(error?.status || 0));
          if (!retryable) throw error;
          // A daily/long token cooldown is not an invitation to retry early.
          // Preserve the provider gate and let the UI keep the user's input.
          if (Number(error?.retryAfterMs) > 8000) throw error;
          if (attempt < sameProviderAttempts - 1) {
            const delay = Math.max(1200, Number(error?.retryAfterMs) || 1500);
            await waitForRequestSlot(delay, context.signal);
            continue;
          }
          if (index === candidates.length - 1) throw error;
        }
      }
    }
    throw lastError || new Error('没有可用的 AI。');
  }

  async function saveCredential(provider, key) {
    const data = await jsonFetch(fetchImpl, '/api/ai/cloud/credential', {
      method: 'POST',
      body: JSON.stringify({ provider, key })
    });
    statusCache.at = 0;
    return data;
  }

  async function clearCredential(provider) {
    const data = await jsonFetch(fetchImpl, '/api/ai/cloud/clear', {
      method: 'POST',
      body: JSON.stringify({ provider })
    });
    statusCache.at = 0;
    return data;
  }

  async function testProvider(provider, model, baseUrl = '') {
    return jsonFetch(fetchImpl, '/api/ai/cloud/test', {
      method: 'POST',
      body: JSON.stringify({ provider, model, transactionId:globalThis.crypto.randomUUID(), ...(provider === 'custom' ? { baseUrl } : {}) })
    });
  }

  return {
    narrate: (settings, context = {}) => {
      const providerKey=settings?.forceCloudAssist||settings?.mode==='auto-stable' ? settings.preferred||'groq'
        : settings?.mode==='hybrid-assist'?'local':settings?.mode||loadV31AiSettings(storage).mode;
      const timeout = AbortSignal.timeout(context.foregroundMs || (settings?.mode==='local'?180000:20*60*1000));
      const signal = context.signal ? AbortSignal.any([context.signal,timeout]) : timeout;
      return gate.run(() => narrateOnce(settings,{...context,signal}), signal, providerKey,
        context.foregroundMs ? {maxWaitMs:250} : undefined);
    },
    status,
    pin,
    loadSticky,
    saveCredential,
    clearCredential,
    testProvider: (...args) => gate.run(()=>testProvider(...args),undefined,args[0]),
    loadSettings: () => loadV31AiSettings(storage),
    saveSettings: (value) => saveV31AiSettings(value, storage)
  };
}
