#!/usr/bin/env node
import http from 'node:http';
import { URL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN || '*';
const GATEWAY_URL = (process.env.OPENCLAW_GATEWAY_URL || 'http://127.0.0.1:18789').replace(/\/+$/,'');

function loadGatewayTokenFromConfig(){
  try{
    const cfgPath = path.join(os.homedir(), '.openclaw', 'openclaw.json');
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const cfg = JSON.parse(raw);
    const tok = String(cfg?.gateway?.auth?.token || '').trim();
    if(!tok || tok === '__OPENCLAW_REDACTED__') return '';
    return tok;
  }catch{
    return '';
  }
}

const GATEWAY_TOKEN = process.env.OPENCLAW_GATEWAY_TOKEN || loadGatewayTokenFromConfig();
const ENABLE_GATEWAY_SKILLS = process.env.ENABLE_GATEWAY_SKILLS === '1';

const BINANCE_BASES = [
  'https://www.binance.com',
  'https://web3.binance.com'
];

const CACHE_TTL_MS = Number(process.env.SNAPSHOT_TTL_MS || 45_000);
const AGENT_RELAY_CACHE_TTL_MS = Number(process.env.AGENT_RELAY_CACHE_TTL_MS || 10*60_000);
const AGENT_RELAY_RETRY_MS = Number(process.env.AGENT_RELAY_RETRY_MS || 2*60_000);
const AGENT_RELAY_PERSIST_FILE = process.env.AGENT_RELAY_PERSIST_FILE || path.join(os.homedir(), 'Downloads', '.xian-agent-relay-cache.json');
const AGENT_RELAY_PERSIST_MAX_AGE_MS = Number(process.env.AGENT_RELAY_PERSIST_MAX_AGE_MS || 24*60*60_000);
const SERVICE_AGENT_TIMEOUT_MS = Number(process.env.SERVICE_AGENT_TIMEOUT_MS || 120_000);
const SERVICE_AGENT_QUEUE_WAIT_MS = Number(process.env.SERVICE_AGENT_QUEUE_WAIT_MS || 8_000);
const SERVICE_AGENT_QUEUE_POLL_MS = Number(process.env.SERVICE_AGENT_QUEUE_POLL_MS || 300);
const cache = {
  snapshotAt: 0,
  snapshotRows: [],
  snapshotMeta: null,
};
const agentRelayState = {
  inflight: false,
  lastTryAt: 0,
  lastSuccessAt: 0,
  lastError: '',
  payload: null,
};
const serviceDecisionState = {
  inflight: false,
  lastStartAt: 0,
  lastEndAt: 0,
  lastError: '',
};

function persistAgentRelayPayload(payload){
  try{
    if(!payload?.ok || !Array.isArray(payload?.rows) || !payload.rows.length) return;
    const out = {
      savedAt: Date.now(),
      payload: {
        ok: true,
        source: payload.source || 'openclaw-agent-relay',
        route: payload.route || 'gateway:agent-relay',
        rankMode: payload.rankMode || 'main',
        syncedAt: Number(payload.syncedAt || Date.now()),
        rows: payload.rows,
        sources: payload.sources || {rank:'OK',token:'WARN',audit:'WARN',signal:'WARN',meme:'WARN',address:'WARN'}
      }
    };
    fs.writeFileSync(AGENT_RELAY_PERSIST_FILE, JSON.stringify(out), 'utf8');
  }catch{}
}

function restoreAgentRelayPayload(){
  try{
    if(!fs.existsSync(AGENT_RELAY_PERSIST_FILE)) return;
    const raw = fs.readFileSync(AGENT_RELAY_PERSIST_FILE, 'utf8');
    const obj = JSON.parse(raw || '{}');
    const savedAt = Number(obj?.savedAt || 0);
    const age = Date.now() - savedAt;
    if(!savedAt || age < 0 || age > AGENT_RELAY_PERSIST_MAX_AGE_MS) return;

    const payload = obj?.payload;
    if(!payload?.ok || !Array.isArray(payload?.rows) || !payload.rows.length) return;

    agentRelayState.payload = payload;
    agentRelayState.lastSuccessAt = Number(payload.syncedAt || savedAt || Date.now());
    agentRelayState.lastError = '';
  }catch{}
}

restoreAgentRelayPayload();

const clamp = (v, min, max) => Math.max(min, Math.min(max, Number.isFinite(v) ? v : min));
const toNum = (v, d=0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const sleep = (ms)=>new Promise(r=>setTimeout(r, Math.max(0, Number(ms)||0)));
const tokenKey = (chainId, ca) => `${chainId || ''}:${String(ca || '').toLowerCase()}`;

function sendJson(res, code, data){
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': ALLOW_ORIGIN,
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
  });
  res.end(JSON.stringify(data));
}

async function fetchJsonWithTimeout(url, opts={}, timeoutMs=12000){
  const ctrl = new AbortController();
  const timer = setTimeout(()=>ctrl.abort(), timeoutMs);
  try{
    const res = await fetch(url, {
      ...opts,
      signal: ctrl.signal,
      headers: {
        'Accept': 'application/json',
        ...(opts.headers || {})
      }
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return {ok:res.ok, status:res.status, json, text};
  } catch (e){
    return {ok:false, status:0, error:String(e?.message || e || 'fetch-error')};
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWeb3(path, {method='GET', body, headers={}}={}, timeoutMs=12000){
  let lastErr = 'unreachable';
  for(const base of BINANCE_BASES){
    const url = `${base}${path}`;
    const opts = {method, headers:{...headers}};
    if(body !== undefined){
      opts.body = typeof body === 'string' ? body : JSON.stringify(body);
      opts.headers['Content-Type'] = opts.headers['Content-Type'] || 'application/json';
    }
    const res = await fetchJsonWithTimeout(url, opts, timeoutMs);
    if(res.ok && res.json) return {...res, base};
    lastErr = res.error || `HTTP ${res.status}`;
  }
  return {ok:false, error:lastErr};
}

function normalizeRow(raw, rankScore=50){
  const chainId = String(raw.chainId || '');
  const contractAddress = String(raw.contractAddress || '');
  const k = tokenKey(chainId, contractAddress);
  const ch1 = toNum(raw.percentChange1h ?? raw.ch1, 0);
  const ch24 = toNum(raw.percentChange24h ?? raw.ch24 ?? raw.priceChange, 0);
  const liquidity = toNum(raw.liquidity, 0);
  const top10 = toNum(raw.holdersTop10Percent ?? raw.top10HoldersPercentage, 0);
  const riskBase = clamp(22 + top10*0.12 + (liquidity<100000?6:0), 12, 50);

  return {
    symbol: String(raw.symbol || '').toUpperCase(),
    chainId,
    contractAddress,
    tokenKey: k,
    price: toNum(raw.price, 0),
    open: toNum(raw.open, toNum(raw.price, 0)),
    ch1,
    ch24,
    quoteVol: toNum(raw.volume24h ?? raw.volume, 0),
    marketCap: toNum(raw.marketCap, 0),
    liquidity,
    holders: toNum(raw.holders, 0),
    holdersTop10Percent: top10,
    risk: riskBase,
    riskBase,
    dynamicRisk: riskBase,
    vol: clamp(Math.abs(ch1)/100, 0.02, 0.35),
    theme: 'token',
    audit: 'LOW',
    exitRate: 0,
    sourceScores: {rank:rankScore, token:50, audit:50, signal:50, meme:50, address:50},
    sourceFacts: {},
    hist: []
  };
}

async function fetchUnifiedRank(){
  const body = {rankType:10, chainId:'56', period:50, sortBy:70, orderAsc:false, page:1, size:40};
  const res = await fetchWeb3('/bapi/defi/v1/public/wallet-direct/buw/wallet/market/token/pulse/unified/rank/list', {
    method:'POST', body
  }, 12000);
  if(!res.ok) return {ok:false, error:res.error || 'rank-failed'};
  const tokens = res.json?.data?.tokens;
  if(!Array.isArray(tokens) || !tokens.length) return {ok:false, error:'rank-empty'};

  const rows = tokens.slice(0,30).map((t, i)=>{
    const rankScore = clamp(100 - i*2, 8, 100);
    const row = normalizeRow(t, rankScore);
    row.sourceFacts.rank = `crypto-market-rank 主榜单位次${i+1}`;
    return row;
  });

  return {ok:true, mode:'main', rows, base:res.base};
}

async function fetchFallbackRank(){
  const plans = [
    {chainId:'56', rankType:10, stage:'new'},
    {chainId:'56', rankType:20, stage:'finalizing'},
    {chainId:'56', rankType:30, stage:'migrated'},
    {chainId:'CT_501', rankType:10, stage:'new'},
    {chainId:'CT_501', rankType:20, stage:'finalizing'},
    {chainId:'CT_501', rankType:30, stage:'migrated'}
  ];

  const map = new Map();
  let usedBase = '';

  for(const p of plans){
    const res = await fetchWeb3('/bapi/defi/v1/public/wallet-direct/buw/wallet/market/token/pulse/rank/list', {
      method:'POST', body:{chainId:p.chainId, rankType:p.rankType, limit:40}
    }, 12000);
    if(!res.ok || !Array.isArray(res.json?.data)) continue;
    if(!usedBase && res.base) usedBase = res.base;

    const stageBonus = p.stage === 'migrated' ? 12 : (p.stage === 'finalizing' ? 8 : 4);
    res.json.data.forEach((t, i)=>{
      const rankScore = clamp(100 - i*2 + stageBonus, 8, 100);
      const row = normalizeRow(t, rankScore);
      if(!row.symbol) return;
      row.sourceFacts.rank = `crypto-market-rank 备用榜单(${p.stage})位次${i+1}`;
      const prev = map.get(row.tokenKey);
      if(!prev || rankScore > toNum(prev.sourceScores?.rank, 0)) map.set(row.tokenKey, row);
    });
  }

  const rows = [...map.values()].slice(0,30);
  if(!rows.length) return {ok:false, error:'fallback-empty'};
  return {ok:true, mode:'fallback', rows, base:usedBase};
}

async function getSnapshot(){
  const now = Date.now();
  if(now - cache.snapshotAt < CACHE_TTL_MS && cache.snapshotRows.length){
    return {
      ok:true,
      source:'cache',
      route: cache.snapshotMeta?.route || 'cache:unknown',
      rankMode: cache.snapshotMeta?.rankMode || 'main',
      syncedAt: cache.snapshotAt,
      rows: cache.snapshotRows,
      sources: cache.snapshotMeta?.sources || {rank:'OK',token:'WARN',audit:'WARN',signal:'WARN',meme:'WARN',address:'WARN'}
    };
  }

  let rank = await fetchUnifiedRank();
  if(!rank.ok) rank = await fetchFallbackRank();
  if(!rank.ok){
    return {ok:false, error:'rank-unavailable', rows:[]};
  }

  cache.snapshotAt = now;
  cache.snapshotRows = rank.rows;
  cache.snapshotMeta = {
    rankMode: rank.mode,
    route: rank.mode === 'main' ? 'direct:main-rank' : 'direct:fallback-rank',
    base: rank.base || '',
    sources: {
      rank: rank.mode === 'main' ? 'OK' : 'DEGRADED',
      token:'WARN', audit:'WARN', signal:'WARN', meme:'WARN', address:'WARN'
    }
  };

  return {
    ok:true,
    source:'binance-direct-backend',
    route: cache.snapshotMeta.route,
    rankMode: rank.mode,
    syncedAt: now,
    rows: rank.rows,
    sources: cache.snapshotMeta.sources
  };
}

async function enrichInspect(row){
  const out = JSON.parse(JSON.stringify(row));

  if(out.chainId && out.contractAddress){
    const infoPath = `/bapi/defi/v4/public/wallet-direct/buw/wallet/market/token/dynamic/info?chainId=${encodeURIComponent(out.chainId)}&contractAddress=${encodeURIComponent(out.contractAddress)}`;
    const info = await fetchWeb3(infoPath, {}, 10000);
    if(info.ok && info.json?.data){
      const d = info.json.data;
      out.price = toNum(d.price, out.price);
      out.ch24 = toNum(d.percentChange24h, out.ch24);
      out.ch1 = toNum(d.percentChange1h, out.ch1);
      out.quoteVol = toNum(d.volume24h, out.quoteVol);
      out.marketCap = toNum(d.marketCap, out.marketCap);
      out.liquidity = toNum(d.liquidity, out.liquidity);
      out.holders = toNum(d.holders, out.holders);
      out.holdersTop10Percent = toNum(d.top10HoldersPercentage ?? d.holdersTop10Percent, out.holdersTop10Percent);
      const liqScore = clamp(Math.log10(Math.max(1,out.liquidity))*14, 0, 100);
      const holderScore = clamp(Math.log10(Math.max(1,out.holders))*18, 0, 100);
      const decentralScore = clamp(100 - out.holdersTop10Percent, 0, 100);
      out.sourceScores.token = clamp(liqScore*0.45 + holderScore*0.35 + decentralScore*0.20, 0, 100);
      out.sourceFacts.token = `query-token-info 流动性${Math.round(out.liquidity)} 持币${Math.round(out.holders)} Top10占比${out.holdersTop10Percent.toFixed(1)}%`;
    }

    const audit = await fetchWeb3('/bapi/defi/v1/public/wallet-direct/security/token/audit', {
      method:'POST', body:{binanceChainId:out.chainId, contractAddress:out.contractAddress, requestId:`req_${Date.now()}`}
    }, 12000);
    if(audit.ok && audit.json?.data){
      const d = audit.json.data;
      let scoreAudit = 50;
      const riskLevel = toNum(d.riskLevel, 3);
      if(riskLevel===1) scoreAudit = 88;
      else if(riskLevel===2) scoreAudit = 62;
      else if(riskLevel===3) scoreAudit = 34;
      out.sourceScores.audit = clamp(scoreAudit, 0, 100);
      out.audit = out.sourceScores.audit>=70 ? 'LOW' : (out.sourceScores.audit>=40 ? 'MEDIUM' : 'HIGH');
      out.sourceFacts.audit = `query-token-audit 风险${d.riskLevelEnum || 'UNKNOWN'}`;
    }
  }

  return out;
}

async function tryGatewaySkillSnapshot(){
  if(!ENABLE_GATEWAY_SKILLS) return {ok:false, error:'gateway-skill-disabled'};
  if(!GATEWAY_TOKEN) return {ok:false, error:'gateway-token-missing'};

  // Note: requires gateway tool policies to allow this custom tool.
  const body = {
    tool: 'crypto-market-rank',
    action: 'json',
    args: { rankType:10, chainId:'56', period:50, sortBy:70, orderAsc:false, page:1, size:40 }
  };

  const res = await fetchJsonWithTimeout(`${GATEWAY_URL}/tools/invoke`, {
    method:'POST',
    headers:{'Content-Type':'application/json', 'Authorization':`Bearer ${GATEWAY_TOKEN}`},
    body: JSON.stringify(body)
  }, 12000);

  if(!res.ok){
    const em = res.json?.error?.message || res.error || `HTTP ${res.status || 0}`;
    return {ok:false, error:`gateway-request-failed: ${em}`};
  }

  if(!res.json?.ok){
    const em = res.json?.error?.message || JSON.stringify(res.json?.error || {}) || 'gateway-tool-failed';
    return {ok:false, error:`gateway-tool-unavailable: ${em}`};
  }

  const tokens = res.json?.result?.data?.tokens || res.json?.result?.tokens;
  if(!Array.isArray(tokens) || !tokens.length){
    return {ok:false, error:'gateway-empty-tokens'};
  }

  const rows = tokens.slice(0,30).map((t,i)=>{
    const score = clamp(100 - i*2, 8, 100);
    const row = normalizeRow(t, score);
    row.sourceFacts.rank = `crypto-market-rank gateway位次${i+1}`;
    return row;
  });

  return {
    ok:true,
    source:'openclaw-skill-gateway',
    route:'gateway:crypto-market-rank',
    rankMode:'main',
    syncedAt: Date.now(),
    rows,
    sources:{rank:'OK',token:'WARN',audit:'WARN',signal:'WARN',meme:'WARN',address:'WARN'}
  };
}

function parseJsonFromText(text=''){
  const s = String(text || '').trim();
  if(!s) return null;
  try { return JSON.parse(s); } catch {}

  const m = s.match(/\{[\s\S]*\}/);
  if(!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

async function readJsonBody(req, maxBytes=260_000){
  let size = 0;
  const chunks = [];
  for await (const chunk of req){
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if(size > maxBytes) throw new Error('body-too-large');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if(!text) return {};
  try{
    return JSON.parse(text);
  }catch{
    throw new Error('invalid-json-body');
  }
}

function normalizeServiceAction(action){
  return ['观望','小试','冲关'].includes(String(action||'')) ? String(action) : '观望';
}

function normalizeServiceDecision(raw, fallbackSymbol=''){
  const memory = raw?.memory && typeof raw.memory === 'object' ? raw.memory : {};
  const symbol = String(raw?.symbol || fallbackSymbol || '').toUpperCase();
  const confidence = clamp(toNum(raw?.confidence, 55), 0, 100);
  return {
    action: normalizeServiceAction(raw?.action),
    symbol,
    confidence: Number(confidence.toFixed(2)),
    reason: String(raw?.reason || raw?.note || 'agent decision'),
    memory: {
      shortTerm: String(memory.shortTerm || ''),
      review: String(memory.review || ''),
      longTerm: String(memory.longTerm || ''),
    }
  };
}

async function tryGatewayServiceDecision(context={}){
  if(!ENABLE_GATEWAY_SKILLS) return {ok:false, error:'service-agent-disabled'};
  if(!GATEWAY_TOKEN) return {ok:false, error:'gateway-token-missing'};

  const waitStartAt = Date.now();
  while((auxSkillState?.inflight || agentRelayState?.inflight) && (Date.now() - waitStartAt) < SERVICE_AGENT_QUEUE_WAIT_MS){
    await sleep(SERVICE_AGENT_QUEUE_POLL_MS);
  }
  const queueBusyAfterWait = !!(auxSkillState?.inflight || agentRelayState?.inflight);

  const systemPrompt = [
    '你是虾傲天服务模式决策Agent。',
    '根据输入上下文给出本回合服务决策与记忆沉淀建议。',
    '只输出 JSON，不要代码块，不要解释。',
    'JSON格式：',
    '{',
    '  "action":"观望|小试|冲关",',
    '  "symbol":"可空",',
    '  "confidence": 0-100,',
    '  "reason":"一句话依据",',
    '  "memory":{',
    '    "shortTerm":"短期观察(<=40字)",',
    '    "review":"周期复盘要点(<=60字)",',
    '    "longTerm":"长期经验条目(<=60字)"',
    '  }',
    '}',
    '要求：若信号不足或风险偏高，action优先观望。symbol 为空时由调用方回退。',
    '避免与上一回合依据完全同句；若结论不变，请改写表达并带入最新数值。'
  ].join('\n');

  const userPrompt = JSON.stringify(context || {});
  const body = {
    model: 'openclaw',
    temperature: 0,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };

  serviceDecisionState.inflight = true;
  serviceDecisionState.lastStartAt = Date.now();
  try{
    const res = await fetchJsonWithTimeout(`${GATEWAY_URL}/v1/chat/completions`, {
      method:'POST',
      headers:{'Content-Type':'application/json', 'Authorization':`Bearer ${GATEWAY_TOKEN}`, 'x-openclaw-agent-id':'main'},
      body: JSON.stringify(body)
    }, SERVICE_AGENT_TIMEOUT_MS);

    if(!res.ok){
      const em = res.json?.error?.message || res.error || `HTTP ${res.status || 0}`;
      const busyTag = queueBusyAfterWait ? ' | queue-busy-bypass' : '';
      serviceDecisionState.lastError = `service-agent-request-failed: ${em}${busyTag}`;
      return {ok:false, error:serviceDecisionState.lastError};
    }

    const content = res.json?.choices?.[0]?.message?.content;
    const parsed = parseJsonFromText(content);
    if(!parsed || typeof parsed !== 'object'){
      serviceDecisionState.lastError = `service-agent-invalid-json: ${String(content || '').slice(0,180)}`;
      return {ok:false, error:serviceDecisionState.lastError};
    }

    const fallbackSymbol = String(context?.top3?.[0]?.symbol || '').toUpperCase();
    const decision = normalizeServiceDecision(parsed, fallbackSymbol);
    if(decision.action !== '观望' && !decision.symbol){
      decision.action = '观望';
      decision.reason = `${decision.reason}｜symbol缺失，降级观望`;
    }

    serviceDecisionState.lastError = '';
    return {
      ok:true,
      route:'gateway:service-agent',
      decision,
      raw: parsed
    };
  } finally {
    serviceDecisionState.inflight = false;
    serviceDecisionState.lastEndAt = Date.now();
  }
}

async function tryGatewaySkillSlashSnapshot(previousError='', timeoutMs=60_000){
  if(!ENABLE_GATEWAY_SKILLS) return {ok:false, error:'gateway-skill-slash-disabled'};
  if(!GATEWAY_TOKEN) return {ok:false, error:'gateway-token-missing'};

  const cmdPayload = {
    action: 'json',
    rankType: 10,
    chainId: '56',
    period: 50,
    sortBy: 70,
    orderAsc: false,
    page: 1,
    size: 40
  };

  const userMsg = `/crypto-market-rank ${JSON.stringify(cmdPayload)}`;

  const body = {
    model: 'openclaw',
    temperature: 0,
    messages: [{ role: 'user', content: userMsg }]
  };

  const res = await fetchJsonWithTimeout(`${GATEWAY_URL}/v1/chat/completions`, {
    method:'POST',
    headers:{'Content-Type':'application/json', 'Authorization':`Bearer ${GATEWAY_TOKEN}`, 'x-openclaw-agent-id':'main'},
    body: JSON.stringify(body)
  }, Number(timeoutMs||60000));

  if(!res.ok){
    const em = res.json?.error?.message || res.error || `HTTP ${res.status || 0}`;
    return {ok:false, error:`gateway-skill-slash-request-failed: ${em}`};
  }

  const content = res.json?.choices?.[0]?.message?.content;
  const parsed = parseJsonFromText(content);
  const tokens = parsed?.tokens;
  if(parsed?.code !== '000000' || !Array.isArray(tokens) || !tokens.length){
    return {ok:false, error:`gateway-skill-slash-invalid: ${String(content || '').slice(0,180)}`};
  }

  const rows = tokens.slice(0,30).map((t,i)=>{
    const score = clamp(100 - i*2, 8, 100);
    const row = normalizeRow(t, score);
    row.sourceFacts.rank = `crypto-market-rank slash位次${i+1}`;
    return row;
  });

  return {
    ok:true,
    source:'openclaw-skill-slash',
    route:'gateway:crypto-market-rank:slash',
    rankMode:'main',
    syncedAt: Date.now(),
    rows,
    sources:{rank:'OK',token:'WARN',audit:'WARN',signal:'WARN',meme:'WARN',address:'WARN'}
  };
}

async function tryGatewayAgentSnapshot(previousError=''){
  if(!ENABLE_GATEWAY_SKILLS) return {ok:false, error:'gateway-agent-disabled'};
  if(!GATEWAY_TOKEN) return {ok:false, error:'gateway-token-missing'};

  const systemPrompt = [
    '你是市场数据中转器。',
    '优先调用可用技能获取币安链上榜单（优先 crypto-market-rank）。',
    '只输出 JSON，不要代码块，不要解释。',
    '返回格式：{"ok":true,"route":"gateway:agent-skill","rankMode":"main|fallback","rows":[...],"sources":{...},"error":""}',
    'rows 每条至少包含 symbol, price, ch1, ch24, chainId, contractAddress, sourceScores.rank。',
    'rows 最多 20 条。'
  ].join('\n');

  const userPrompt = previousError
    ? `上次 gateway 直调失败原因：${previousError}。请改用可用技能并返回 JSON。`
    : '请获取最新榜单并返回 JSON。';

  const body = {
    model: 'openclaw',
    temperature: 0,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };

  const agentTimeoutMs = Number(process.env.AGENT_SNAPSHOT_TIMEOUT_MS || 120000);
  const res = await fetchJsonWithTimeout(`${GATEWAY_URL}/v1/chat/completions`, {
    method:'POST',
    headers:{'Content-Type':'application/json', 'Authorization':`Bearer ${GATEWAY_TOKEN}`, 'x-openclaw-agent-id':'main'},
    body: JSON.stringify(body)
  }, agentTimeoutMs);

  if(!res.ok){
    const em = res.json?.error?.message || res.error || `HTTP ${res.status || 0}`;
    return {ok:false, error:`gateway-agent-request-failed: ${em}`};
  }

  const content = res.json?.choices?.[0]?.message?.content;
  const parsed = parseJsonFromText(content);
  if(!parsed || parsed.ok === false){
    return {ok:false, error:`gateway-agent-invalid-json: ${String(parsed?.error || content || '').slice(0,180)}`};
  }

  const rowsRaw = Array.isArray(parsed.rows) ? parsed.rows : [];
  const rows = rowsRaw
    .map((t, i)=>{
      const score = clamp(toNum(t?.sourceScores?.rank, 100 - i*2), 0, 100);
      const row = normalizeRow(t || {}, score);
      row.sourceScores = {
        rank: clamp(toNum(t?.sourceScores?.rank, row.sourceScores.rank), 0, 100),
        token: clamp(toNum(t?.sourceScores?.token, 50), 0, 100),
        audit: clamp(toNum(t?.sourceScores?.audit, 50), 0, 100),
        signal: clamp(toNum(t?.sourceScores?.signal, 50), 0, 100),
        meme: clamp(toNum(t?.sourceScores?.meme, 50), 0, 100),
        address: clamp(toNum(t?.sourceScores?.address, 50), 0, 100),
      };
      row.sourceFacts = {
        rank: String(t?.sourceFacts?.rank || 'agent-skill-rank'),
        token: String(t?.sourceFacts?.token || ''),
        audit: String(t?.sourceFacts?.audit || ''),
        signal: String(t?.sourceFacts?.signal || ''),
        meme: String(t?.sourceFacts?.meme || ''),
        address: String(t?.sourceFacts?.address || ''),
      };
      row.quoteVol = toNum(t?.quoteVol, row.quoteVol);
      row.marketCap = toNum(t?.marketCap, row.marketCap);
      row.liquidity = toNum(t?.liquidity, row.liquidity);
      row.holders = toNum(t?.holders, row.holders);
      row.holdersTop10Percent = toNum(t?.holdersTop10Percent, row.holdersTop10Percent);
      row.sourceFacts.rank = row.sourceFacts.rank || `agent-rank-${i+1}`;
      return row;
    })
    .filter(r=>r.symbol && Number.isFinite(r.price) && r.price>0)
    .slice(0,20);

  if(!rows.length){
    return {ok:false, error:'gateway-agent-empty-rows'};
  }

  const src = parsed.sources || {};
  return {
    ok:true,
    source:'openclaw-agent-relay',
    route:'gateway:agent-relay',
    rankMode: String(parsed.rankMode || 'main') === 'fallback' ? 'fallback' : 'main',
    syncedAt: Date.now(),
    rows,
    sources:{
      rank: String(src.rank || 'OK'),
      token: String(src.token || 'WARN'),
      audit: String(src.audit || 'WARN'),
      signal: String(src.signal || 'WARN'),
      meme: String(src.meme || 'WARN'),
      address: String(src.address || 'WARN')
    }
  };
}

const AUX_SKILL_CACHE_TTL_MS = Number(process.env.AUX_SKILL_CACHE_TTL_MS || 5*60_000);
const AUX_SKILL_RETRY_MS = Number(process.env.AUX_SKILL_RETRY_MS || 300_000);
const AUX_SKILL_TIMEOUT_MS = Number(process.env.AUX_SKILL_TIMEOUT_MS || 60_000);
const auxSkillState = {
  inflight: false,
  lastTryAt: 0,
  lastAt: 0,
  lastError: '',
  data: null,
};

function isSkillParsedOk(parsed){
  if(!parsed || typeof parsed !== 'object') return false;
  if(parsed.code === '000000' || parsed.ok === true || parsed.success === true || parsed.hasResult === true) return true;
  if(Array.isArray(parsed.tokens)) return true;
  if(Array.isArray(parsed.data)) return true;
  if(parsed.total !== undefined) return true;
  return false;
}

async function invokeGatewaySlash(command, timeoutMs=AUX_SKILL_TIMEOUT_MS){
  if(!ENABLE_GATEWAY_SKILLS || !GATEWAY_TOKEN) return {ok:false, error:'gateway-disabled-or-token-missing'};
  const body = {
    model: 'openclaw',
    temperature: 0,
    messages: [{ role: 'user', content: command }]
  };

  const res = await fetchJsonWithTimeout(`${GATEWAY_URL}/v1/chat/completions`, {
    method:'POST',
    headers:{'Content-Type':'application/json', 'Authorization':`Bearer ${GATEWAY_TOKEN}`, 'x-openclaw-agent-id':'main'},
    body: JSON.stringify(body)
  }, Number(timeoutMs || AUX_SKILL_TIMEOUT_MS));

  if(!res.ok){
    const em = res.json?.error?.message || res.error || `HTTP ${res.status || 0}`;
    return {ok:false, error:String(em)};
  }

  const content = res.json?.choices?.[0]?.message?.content;
  const parsed = parseJsonFromText(content);
  if(!isSkillParsedOk(parsed)){
    return {ok:false, error:`invalid-skill-json: ${String(content || '').slice(0,120)}`};
  }

  return {ok:true, parsed, content:String(content||'')};
}

function getAuxSkillSnapshot({allowStale=true}={}){
  if(!auxSkillState.data || !auxSkillState.lastAt) return null;
  const age = Date.now() - Number(auxSkillState.lastAt || 0);
  if(age < 0) return null;
  if(!allowStale && age > AUX_SKILL_CACHE_TTL_MS) return null;
  return {
    ...auxSkillState.data,
    ageMs: age,
    stale: age > AUX_SKILL_CACHE_TTL_MS,
  };
}

function overlayAuxSkills(payload, {allowWarm=true}={}){
  if(!payload?.ok || !Array.isArray(payload?.rows) || !payload.rows.length) return payload;

  const aux = getAuxSkillSnapshot({allowStale:true});
  if(aux){
    payload.sources = Object.assign({rank:'OK',token:'WARN',audit:'WARN',signal:'WARN',meme:'WARN',address:'WARN'}, payload.sources || {}, aux.sources || {});
    const head = payload.rows[0];
    if(head){
      head.sourceFacts = Object.assign({}, head.sourceFacts || {}, aux.headFacts || {});
    }
  }

  if(allowWarm && (!aux || aux.stale || aux.ageMs >= AUX_SKILL_CACHE_TTL_MS*0.8)){
    maybeWarmAuxSkills(payload.rows[0]);
  }

  return payload;
}

function maybeWarmAuxSkills(headRow){
  const now = Date.now();
  if(serviceDecisionState.inflight){
    auxSkillState.lastError = 'deferred:service-agent-inflight';
    return;
  }
  if(auxSkillState.inflight) return;
  if(now - Number(auxSkillState.lastTryAt || 0) < AUX_SKILL_RETRY_MS) return;

  const symbol = String(headRow?.symbol || '').toUpperCase();
  const contractAddress = String(headRow?.contractAddress || '');
  if(!symbol) return;

  auxSkillState.inflight = true;
  auxSkillState.lastTryAt = now;

  (async()=>{
    const cmds = {
      token: `/query-token-info ${JSON.stringify({action:'json', keyword:symbol, chainId:'56', page:1, size:1})}`,
      audit: contractAddress
        ? `/query-token-audit ${JSON.stringify({action:'json', chainId:'56', contractAddress})}`
        : '',
      signal: `/trading-signal ${JSON.stringify({action:'json', chainId:'56', page:1, size:20})}`,
      meme: `/meme-rush ${JSON.stringify({action:'json', chainId:'56', page:1, size:20, rankType:10})}`,
      address: '',
    };

    const tokenRes = await invokeGatewaySlash(cmds.token, AUX_SKILL_TIMEOUT_MS);
    const auditRes = cmds.audit
      ? await invokeGatewaySlash(cmds.audit, AUX_SKILL_TIMEOUT_MS)
      : {ok:false, error:'audit-skip-no-contract'};
    const signalRes = await invokeGatewaySlash(cmds.signal, AUX_SKILL_TIMEOUT_MS);
    const memeRes = await invokeGatewaySlash(cmds.meme, AUX_SKILL_TIMEOUT_MS);

    const sources = {
      token: tokenRes.ok ? 'OK' : 'WARN',
      audit: auditRes.ok ? 'OK' : 'WARN',
      signal: signalRes.ok ? 'OK' : 'WARN',
      meme: memeRes.ok ? 'OK' : 'WARN',
      address: 'WARN',
    };

    const headFacts = {
      token: tokenRes.ok ? `query-token-info 命中:${symbol}` : '',
      audit: auditRes.ok ? `query-token-audit 命中:${symbol}` : '',
      signal: signalRes.ok ? 'trading-signal 已采集' : '',
      meme: memeRes.ok ? 'meme-rush 已采集' : '',
      address: '',
    };

    const errors = {
      token: tokenRes.ok ? '' : String(tokenRes.error || ''),
      audit: auditRes.ok ? '' : String(auditRes.error || ''),
      signal: signalRes.ok ? '' : String(signalRes.error || ''),
      meme: memeRes.ok ? '' : String(memeRes.error || ''),
    };

    return {ok:true, sources, headFacts, errors};
  })()
    .then((out)=>{
      if(out?.ok){
        auxSkillState.data = out;
        auxSkillState.lastAt = Date.now();
        const allWarn = Object.values(out.sources || {}).every(v=>String(v||'')==='WARN');
        auxSkillState.lastError = allWarn ? JSON.stringify(out.errors || {}) : '';
      }else{
        auxSkillState.lastError = String(out?.error || 'aux-skill-failed');
      }
    })
    .catch((e)=>{
      auxSkillState.lastError = String(e?.message || e || 'aux-skill-exception');
    })
    .finally(()=>{
      auxSkillState.inflight = false;
    });
}

function getAgentRelayPayload({allowStale=false}={}){
  const age = Date.now() - Number(agentRelayState.lastSuccessAt || 0);
  if(!agentRelayState.payload || age < 0) return null;

  const fresh = age < AGENT_RELAY_CACHE_TTL_MS;
  if(!fresh && !allowStale) return null;

  return {
    ...agentRelayState.payload,
    route: fresh ? 'gateway:agent-relay-cache' : 'gateway:agent-relay-stale',
    syncedAt: Date.now(),
    agentCachedAt: agentRelayState.lastSuccessAt,
    agentCacheAgeMs: age,
    agentCacheStale: !fresh,
  };
}

function maybeWarmAgentRelay(previousError=''){
  const now = Date.now();
  if(serviceDecisionState.inflight){
    agentRelayState.lastError = 'deferred:service-agent-inflight';
    return;
  }
  if(agentRelayState.inflight) return;
  if(now - Number(agentRelayState.lastTryAt || 0) < AGENT_RELAY_RETRY_MS) return;

  agentRelayState.inflight = true;
  agentRelayState.lastTryAt = now;
  (async()=>{
    const warmSlashTimeout = Number(process.env.AGENT_SKILL_SLASH_WARM_TIMEOUT_MS || 180_000);
    const slash = await tryGatewaySkillSlashSnapshot(previousError, warmSlashTimeout);
    if(slash?.ok) return slash;
    const relay = await tryGatewayAgentSnapshot(slash?.error || previousError || '');
    if(relay?.ok) return relay;
    return {ok:false, error: `${slash?.error || 'gateway-skill-slash-failed'} | ${relay?.error || 'agent-relay-failed'}`};
  })()
    .then((payload)=>{
      if(payload?.ok){
        agentRelayState.payload = payload;
        agentRelayState.lastSuccessAt = Date.now();
        agentRelayState.lastError = '';
        persistAgentRelayPayload(payload);
      }else{
        agentRelayState.lastError = String(payload?.error || 'agent-relay-failed');
      }
    })
    .catch((e)=>{
      agentRelayState.lastError = String(e?.message || e || 'agent-relay-exception');
    })
    .finally(()=>{
      agentRelayState.inflight = false;
    });
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

  if(req.method === 'OPTIONS'){
    return sendJson(res, 200, {ok:true});
  }

  if(reqUrl.pathname === '/api/market/health'){
    return sendJson(res, 200, {
      ok:true,
      now: Date.now(),
      mode: ENABLE_GATEWAY_SKILLS ? 'gateway+fallback' : 'direct',
      gateway: { url: GATEWAY_URL, token: !!GATEWAY_TOKEN },
      cache: { ageMs: cache.snapshotAt ? Date.now() - cache.snapshotAt : null, size: cache.snapshotRows.length, route: cache.snapshotMeta?.route || null },
      agentRelay: {
        inflight: agentRelayState.inflight,
        lastTryAt: agentRelayState.lastTryAt || null,
        lastSuccessAt: agentRelayState.lastSuccessAt || null,
        lastError: agentRelayState.lastError || '',
        hasPayload: !!agentRelayState.payload,
        cacheAgeMs: agentRelayState.lastSuccessAt ? (Date.now() - agentRelayState.lastSuccessAt) : null,
        cacheFresh: agentRelayState.lastSuccessAt ? ((Date.now() - agentRelayState.lastSuccessAt) < AGENT_RELAY_CACHE_TTL_MS) : false
      },
      auxSkills: {
        inflight: auxSkillState.inflight,
        lastTryAt: auxSkillState.lastTryAt || null,
        lastAt: auxSkillState.lastAt || null,
        lastError: auxSkillState.lastError || '',
        hasData: !!auxSkillState.data,
        cacheAgeMs: auxSkillState.lastAt ? (Date.now() - auxSkillState.lastAt) : null,
        cacheFresh: auxSkillState.lastAt ? ((Date.now() - auxSkillState.lastAt) < AUX_SKILL_CACHE_TTL_MS) : false,
        sources: auxSkillState.data?.sources || null,
        errors: auxSkillState.data?.errors || null
      },
      serviceAgent: {
        inflight: serviceDecisionState.inflight,
        lastStartAt: serviceDecisionState.lastStartAt || null,
        lastEndAt: serviceDecisionState.lastEndAt || null,
        lastError: serviceDecisionState.lastError || ''
      }
    });
  }

  if(reqUrl.pathname === '/api/market/snapshot' && req.method === 'GET'){
    try{
      const noWarm = String(reqUrl.searchParams.get('noWarm') || '') === '1';
      const gwTool = await tryGatewaySkillSnapshot();
      let payload = gwTool;
      let gwSlash = null;

      if(!payload?.ok){
        const cachedAgent = getAgentRelayPayload({allowStale:true});
        if(cachedAgent?.ok){
          payload = cachedAgent;
          if(!noWarm && (cachedAgent.agentCacheStale || cachedAgent.agentCacheAgeMs >= AGENT_RELAY_CACHE_TTL_MS*0.8)){
            maybeWarmAgentRelay(gwTool?.error || '');
          }
        }else{
          const quickSlashTimeout = Number(process.env.AGENT_SKILL_SLASH_QUICK_TIMEOUT_MS || 2_500);
          gwSlash = await tryGatewaySkillSlashSnapshot(gwTool?.error || '', quickSlashTimeout);
          if(gwSlash?.ok){
            payload = gwSlash;
          }
        }
      }

      if(!payload?.ok){
        const upstreamErr = gwSlash?.error || gwTool?.error || '';
        if(!noWarm) maybeWarmAgentRelay(upstreamErr);
        payload = await getSnapshot();
        if(payload?.ok){
          const warmHint = noWarm
            ? 'warm-skipped'
            : (agentRelayState.inflight ? 'agent-relay-warming' : (agentRelayState.lastError || 'agent-relay-not-ready'));
          payload.gatewayError = `${upstreamErr}${upstreamErr ? ' | ' : ''}${warmHint}`;
          payload.gatewayAttempted = ENABLE_GATEWAY_SKILLS;
        }
      }

      if(payload?.ok && payload?.rows?.length){
        payload = overlayAuxSkills(payload, {allowWarm: !noWarm});
        cache.snapshotAt = Number(payload.syncedAt || Date.now());
        cache.snapshotRows = payload.rows;
        cache.snapshotMeta = {
          rankMode: payload.rankMode || 'main',
          route: payload.route || 'unknown',
          sources: payload.sources || {rank:'OK',token:'WARN',audit:'WARN',signal:'WARN',meme:'WARN',address:'WARN'}
        };
      }

      return sendJson(res, payload.ok ? 200 : 503, payload);
    }catch(err){
      return sendJson(res, 500, {ok:false, error:String(err?.message || err || 'snapshot-error')});
    }
  }

  if(reqUrl.pathname === '/api/market/inspect' && req.method === 'GET'){
    try{
      const symbol = String(reqUrl.searchParams.get('symbol') || '').toUpperCase();
      if(!symbol) return sendJson(res, 400, {ok:false, error:'symbol-required'});

      const snap = await getSnapshot();
      if(!snap.ok || !snap.rows?.length) return sendJson(res, 503, {ok:false, error:'snapshot-unavailable'});

      const row = snap.rows.find(r=>String(r.symbol).toUpperCase()===symbol);
      if(!row) return sendJson(res, 404, {ok:false, error:'symbol-not-found'});

      const enriched = await enrichInspect(row);
      return sendJson(res, 200, {ok:true, row:enriched, source:'binance-direct-backend', syncedAt:Date.now()});
    }catch(err){
      return sendJson(res, 500, {ok:false, error:String(err?.message || err || 'inspect-error')});
    }
  }

  if(reqUrl.pathname === '/api/agent/service/decide' && req.method === 'POST'){
    try{
      const body = await readJsonBody(req);
      const out = await tryGatewayServiceDecision(body || {});
      if(!out.ok) return sendJson(res, 503, {ok:false, error:out.error || 'service-agent-failed'});
      return sendJson(res, 200, {
        ok:true,
        route: out.route,
        decision: out.decision,
        now: Date.now()
      });
    }catch(err){
      return sendJson(res, 400, {ok:false, error:String(err?.message || err || 'service-agent-error')});
    }
  }

  sendJson(res, 404, {ok:false, error:'not-found'});
});

server.listen(PORT, HOST, () => {
  console.log(`[xian-backend] listening on http://${HOST}:${PORT}`);
  console.log(`[xian-backend] mode=${ENABLE_GATEWAY_SKILLS ? 'gateway+fallback' : 'direct'}`);
  if(ENABLE_GATEWAY_SKILLS){
    console.log(`[xian-backend] gateway=${GATEWAY_URL} token=${GATEWAY_TOKEN ? 'set' : 'missing'}`);
    console.log(`[xian-backend] agentRelay cache=${AGENT_RELAY_PERSIST_FILE} restored=${agentRelayState.payload ? 'yes' : 'no'}`);
    maybeWarmAgentRelay('startup-prewarm');
    if(agentRelayState.payload?.rows?.[0]){
      maybeWarmAuxSkills(agentRelayState.payload.rows[0]);
    }
  }
});
