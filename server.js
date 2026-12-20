import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, 'public');
loadEnv(path.join(__dirname, '.env'));
const port = Number(process.env.PORT || 4173);
const databasePath = path.resolve(__dirname, process.env.DATABASE_PATH || './data/memory-network.sqlite');
mkdirSync(path.dirname(databasePath), { recursive: true });
const db = new DatabaseSync(databasePath);
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, scope TEXT NOT NULL, domain TEXT NOT NULL, type TEXT NOT NULL, content TEXT NOT NULL, source_agent TEXT NOT NULL, source_label TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', sensitivity TEXT NOT NULL DEFAULT 'team', confidence REAL NOT NULL DEFAULT 0.9, version INTEGER NOT NULL DEFAULT 1, memorax_task_id TEXT, memorax_status TEXT NOT NULL DEFAULT 'local-only');
CREATE TABLE IF NOT EXISTS edges (id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL, relation TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS handoffs (id TEXT PRIMARY KEY, from_agent TEXT NOT NULL, to_agent TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, open_questions TEXT NOT NULL, next_steps TEXT NOT NULL, memory_ids TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS conflicts (id TEXT PRIMARY KEY, topic TEXT NOT NULL, left_memory_id TEXT NOT NULL, right_memory_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', resolution TEXT, winner_memory_id TEXT, rationale TEXT, created_at TEXT NOT NULL, resolved_at TEXT);
CREATE TABLE IF NOT EXISTS audit (id TEXT PRIMARY KEY, action TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, actor TEXT NOT NULL, detail TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);

seedIfEmpty();

const server = http.createServer(async (req, res) => {
  applyHeaders(res);
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) {
      await routeApi(req, res, url);
      return;
    }
    serveStatic(url.pathname, res);
  } catch (error) {
    const status = error.status || 500;
    json(res, status, { error: error.message || 'Internal server error' });
  }
});
server.listen(port, '127.0.0.1', () => {
  console.log(`Memory Network running at http://127.0.0.1:${port}`);
  console.log(`MemoraX: ${process.env.MEMORAX_API_KEY ? 'configured' : 'demo mode'}`);
  console.log(`Model: ${process.env.MODEL_API_KEY ? process.env.MODEL_NAME || 'configured' : 'demo mode'}`);
});

async function routeApi(req, res, url) {
  const p = url.pathname;
  if (req.method === 'GET' && p === '/api/health') return json(res, 200, { ok: true, memoryProvider: process.env.MEMORAX_API_KEY ? 'memorax' : 'demo', modelProvider: process.env.MODEL_API_KEY ? 'openai-compatible' : 'demo' });
  if (req.method === 'GET' && p === '/api/overview') return json(res, 200, getOverview());
  if (req.method === 'GET' && p === '/api/memories') return json(res, 200, getMemories(url.searchParams));
  if (req.method === 'POST' && p === '/api/memories') return createMemory(req, res);
  const restore = p.match(/^\/api\/memories\/([\w-]+)\/restore$/);
  if (restore && req.method === 'POST') {
    const id = restore[1];
    db.exec('BEGIN IMMEDIATE');
    try {
      const m = db.prepare('SELECT status,version FROM memories WHERE id=?').get(id);
      if (!m || m.status !== 'deleted') throw Object.assign(new Error(m?'只能恢复已撤回的记忆':'未找到记忆'),{status:m?409:404});
      const parent = db.prepare("SELECT 1 FROM edges WHERE to_id=? AND status!='active' LIMIT 1").get(id);
      const status = parent ? 'stale' : 'active';
      db.prepare('UPDATE memories SET status=?,updated_at=?,version=version+1 WHERE id=?').run(status,new Date().toISOString(),id);
      audit('memory.restored','memory',id,'user',{version:m.version+1,status,downstreamRestored:false});
      db.exec('COMMIT');return json(res,200,{id,status});
    } catch(e){db.exec('ROLLBACK');throw e;}
  }
  const memoryMatch = p.match(/^\/api\/memories\/([\w-]+)$/);
  if (memoryMatch && req.method === 'PATCH') return updateMemory(memoryMatch[1], req, res);
  if (memoryMatch && req.method === 'DELETE') return deleteMemory(memoryMatch[1], req, res);
  if (req.method === 'POST' && p === '/api/impact/preview') return impactPreview(req, res);
  if (req.method === 'GET' && p === '/api/handoffs') return json(res, 200, listHandoffs());
  if (req.method === 'POST' && p === '/api/handoffs') return createHandoff(req, res);
  if (req.method === 'GET' && p === '/api/conflicts') return json(res, 200, listConflicts());
  const conflictMatch = p.match(/^\/api\/conflicts\/([\w-]+)\/resolve$/);
  if (conflictMatch && req.method === 'POST') return resolveConflict(conflictMatch[1], req, res);
  if (req.method === 'POST' && p === '/api/ask') return ask(req, res);
  if (req.method === 'GET' && p === '/api/audit') return json(res, 200, db.prepare('SELECT * FROM audit ORDER BY created_at DESC LIMIT 100').all().map(parseAudit));
  if (req.method === 'GET' && p === '/api/settings') return json(res, 200, getSettings());
  if (req.method === 'POST' && p === '/api/settings') return saveSettings(req, res);
  return json(res, 404, { error: 'API route not found' });
}

function getOverview() {
  const memories = getMemories(new URLSearchParams());
  const active = memories.filter(x => x.status === 'active');
  return {
    counts: { memories: active.length, core: active.filter(x => x.scope === 'core').length, domains: new Set(active.map(x => x.domain)).size, handoffs: db.prepare("SELECT COUNT(*) n FROM handoffs WHERE status='active'").get().n, openConflicts: db.prepare("SELECT COUNT(*) n FROM conflicts WHERE status='open'").get().n, stale: memories.filter(x => x.status === 'stale').length },
    agents: [
      { id: 'agent-research', name: 'Research', role: '证据与调研', color: 'violet' },
      { id: 'agent-strategy', name: 'Strategy', role: '方案与决策', color: 'blue' },
      { id: 'agent-delivery', name: 'Delivery', role: '执行与交付', color: 'mint' }
    ],
    edges: db.prepare('SELECT * FROM edges WHERE status = ?').all('active'),
    memories,
    latestAudit: db.prepare('SELECT * FROM audit ORDER BY created_at DESC LIMIT 6').all().map(parseAudit)
  };
}

function getMemories(params) {
  const rows = db.prepare('SELECT * FROM memories ORDER BY created_at DESC').all();
  return rows.map(parseMemory).filter(m => !params.get('status') || m.status === params.get('status')).filter(m => !params.get('domain') || m.domain === params.get('domain'));
}

function parseMemory(m) {
  return { id: m.id, scope: m.scope, domain: m.domain, type: m.type, content: m.content, agentId: m.source_agent, sourceLabel: m.source_label, createdAt: m.created_at, updatedAt: m.updated_at, status: m.status, sensitivity: m.sensitivity, confidence: m.confidence, version: m.version, memoraxTaskId: m.memorax_task_id, memoraxStatus: m.memorax_status, dependents: db.prepare('SELECT to_id, relation, status FROM edges WHERE from_id=?').all(m.id) };
}

async function createMemory(req, res) {
  const body = await readBody(req);
  const content = requiredText(body.content, 'content', 2000);
  const now = new Date().toISOString();
  const id = `M-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 4).toUpperCase()}`;
  const agentId = body.agentId || 'agent-research';
  let remote = { taskId: null, status: 'local-only' };
  if (process.env.MEMORAX_API_KEY) remote = await memoraxAdd({ content, agentId, sessionId: body.sessionId || `session-${Date.now()}` });
  db.prepare('INSERT INTO memories (id,scope,domain,type,content,source_agent,source_label,created_at,updated_at,status,sensitivity,confidence,version,memorax_task_id,memorax_status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, body.scope === 'core' ? 'core' : 'domain', clean(body.domain || 'research', 40), clean(body.type || 'insight', 40), content, agentId, clean(body.sourceLabel || '现场输入', 80), now, now, 'active', clean(body.sensitivity || 'team', 20), Math.max(0, Math.min(1, Number(body.confidence ?? 0.88))), 1, remote.taskId, remote.status);
  if (Array.isArray(body.derivedFrom)) for (const parent of body.derivedFrom.slice(0, 20)) addEdge(parent, id, 'derived');
  audit('memory.created', 'memory', id, agentId, { scope: body.scope || 'domain', domain: body.domain || 'research', memoraxStatus: remote.status });
  json(res, 201, { memory: parseMemory(db.prepare('SELECT * FROM memories WHERE id=?').get(id)), remote });
}

async function updateMemory(id, req, res) {
  const current = db.prepare('SELECT * FROM memories WHERE id=?').get(id);
  if (!current) return json(res, 404, { error: 'Memory not found' });
  if (current.status === 'deleted') return json(res, 409, { error: 'Deleted memory cannot be edited' });
  const body = await readBody(req);
  const content = requiredText(body.content, 'content', 2000);
  const affected = descendants(id);
  const now = new Date().toISOString();
  db.prepare('UPDATE memories SET content=?,updated_at=?,version=version+1 WHERE id=?').run(content, now, id);
  markDependentsStale(affected, 'source-memory-updated');
  audit('memory.updated', 'memory', id, 'user', { version: current.version + 1, invalidatedDependents: affected });
  json(res, 200, { memory: parseMemory(db.prepare('SELECT * FROM memories WHERE id=?').get(id)), invalidatedDependents: affected });
}

async function deleteMemory(id, req, res) {
  const current = db.prepare('SELECT * FROM memories WHERE id=?').get(id);
  if (!current) return json(res, 404, { error: 'Memory not found' });
  if (current.status === 'deleted') return json(res, 200, { alreadyDeleted: true, platformDeletion: 'not-supported-by-public-api' });
  const affected = descendants(id);
  const now = new Date().toISOString();
  db.prepare('UPDATE memories SET status=?,updated_at=?,version=version+1 WHERE id=?').run('deleted', now, id);
  db.prepare('UPDATE edges SET status=? WHERE from_id=? OR to_id=?').run('invalidated', id, id);
  markDependentsStale(affected, 'source-memory-deleted');
  const proof = createHash('sha256').update(`${id}:${current.version + 1}:${now}:${affected.join(',')}`).digest('hex').slice(0, 16);
  audit('memory.deleted', 'memory', id, 'user', { invalidatedDependents: affected, proof, platformDeletion: 'not-supported-by-public-api' });
  json(res, 200, { id, status: 'deleted-in-app', invalidatedDependents: affected, proof, platformDeletion: 'not-supported-by-public-api', notice: '已在本应用中停止使用并使引用失效；公开 MemoraX API 未提供主动删除端点，因此无法声称远端物理删除。' });
}

async function impactPreview(req, res) {
  const { memoryId } = await readBody(req);
  const m = db.prepare('SELECT * FROM memories WHERE id=?').get(memoryId);
  if (!m) return json(res, 404, { error: 'Memory not found' });
  const impacted = descendants(memoryId).map(id => entitySummary(id)).filter(Boolean);
  json(res, 200, { memory: parseMemory(m), impacted, count: impacted.length, operations: impacted.map(x => `${x.kind} ${x.id} 将标记为待更新`) });
}

function descendants(id) {
  const seen = new Set(); const queue = [id];
  while (queue.length) {
    const current = queue.shift();
    for (const edge of db.prepare("SELECT to_id FROM edges WHERE from_id=? AND status='active'").all(current)) if (!seen.has(edge.to_id)) { seen.add(edge.to_id); queue.push(edge.to_id); }
  }
  return [...seen];
}
function entitySummary(id) {
  const memory = db.prepare('SELECT id,content,status FROM memories WHERE id=?').get(id);
  if (memory) return { id, kind: '记忆', label: memory.content.slice(0, 75), status: memory.status };
  const handoff = db.prepare('SELECT id,title,status FROM handoffs WHERE id=?').get(id);
  if (handoff) return { id, kind: '交接摘要', label: handoff.title, status: handoff.status };
  const conflict = db.prepare('SELECT id,topic,status FROM conflicts WHERE id=?').get(id);
  if (conflict) return { id, kind: '冲突记录', label: conflict.topic, status: conflict.status };
  return null;
}
function markDependentsStale(ids, reason) {
  for (const id of ids) {
    const m = db.prepare('SELECT id FROM memories WHERE id=?').get(id);
    if (m) db.prepare("UPDATE memories SET status='stale',updated_at=? WHERE id=? AND status='active'").run(new Date().toISOString(), id);
    const h = db.prepare('SELECT id FROM handoffs WHERE id=?').get(id);
    if (h) db.prepare("UPDATE handoffs SET status='stale' WHERE id=?").run(id);
    const c = db.prepare('SELECT id FROM conflicts WHERE id=?').get(id);
    if (c) db.prepare("UPDATE conflicts SET status='needs-review' WHERE id=?").run(id);
    db.prepare('UPDATE edges SET status=? WHERE to_id=?').run('invalidated', id);
    audit('dependency.invalidated', 'dependency', id, 'system', { reason });
  }
}

function listHandoffs() {
  return db.prepare('SELECT * FROM handoffs ORDER BY created_at DESC').all().map(h => ({ id:h.id, fromAgent:h.from_agent, toAgent:h.to_agent, title:h.title, summary:h.summary, openQuestions:JSON.parse(h.open_questions), nextSteps:JSON.parse(h.next_steps), memoryIds:JSON.parse(h.memory_ids), status:h.status, createdAt:h.created_at }));
}
async function createHandoff(req, res) {
  const body = await readBody(req);
  const from = body.fromAgent || 'agent-research'; const to = body.toAgent || 'agent-strategy';
  const summary = requiredText(body.summary, 'summary', 3000);
  const memoryIds = [...new Set(Array.isArray(body.memoryIds) ? body.memoryIds : [])];
  if (!memoryIds.length || memoryIds.length > 30 || memoryIds.some(id => typeof id !== 'string' || !db.prepare("SELECT 1 FROM memories WHERE id=? AND status='active'").get(id))) return json(res, 400, {error:'请选择 1 至 30 条仍然有效的来源记忆'});
  const id = `H-${randomUUID().slice(0, 8).toUpperCase()}`; const now = new Date().toISOString();
  db.prepare('INSERT INTO handoffs (id,from_agent,to_agent,title,summary,open_questions,next_steps,memory_ids,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, from, to, clean(body.title || 'Agent 交接', 120), summary, JSON.stringify(body.openQuestions || []), JSON.stringify(body.nextSteps || []), JSON.stringify(memoryIds), 'active', now);
  memoryIds.forEach(memoryId => addEdge(memoryId, id, 'handoff-reference'));
  audit('handoff.created', 'handoff', id, from, { toAgent: to, referenceCount: memoryIds.length });
  json(res, 201, { handoff: listHandoffs().find(h => h.id === id) });
}

function listConflicts() {
  return db.prepare('SELECT * FROM conflicts ORDER BY created_at DESC').all().map(c => ({ id:c.id, topic:c.topic, leftMemory:getMemories(new URLSearchParams()).find(m=>m.id===c.left_memory_id)||null, rightMemory:getMemories(new URLSearchParams()).find(m=>m.id===c.right_memory_id)||null, status:c.status, resolution:c.resolution, winnerMemoryId:c.winner_memory_id, rationale:c.rationale, createdAt:c.created_at, resolvedAt:c.resolved_at }));
}
async function resolveConflict(id, req, res) {
  const conflict = db.prepare('SELECT * FROM conflicts WHERE id=?').get(id);
  if (!conflict) return json(res, 404, { error:'Conflict not found' });
  const body = await readBody(req);
  const resolution = ['left','right','merge','coexist'].includes(body.resolution) ? body.resolution : null;
  if (!resolution) return json(res, 400, { error:'resolution must be left, right, merge, or coexist' });
  const winner = resolution === 'left' ? conflict.left_memory_id : resolution === 'right' ? conflict.right_memory_id : null;
  const now = new Date().toISOString();
  db.prepare("UPDATE conflicts SET status='resolved',resolution=?,winner_memory_id=?,rationale=?,resolved_at=? WHERE id=?").run(resolution, winner, clean(body.rationale || '用户裁决', 500), now, id);
  audit('conflict.resolved','conflict',id,'user',{resolution,winnerMemoryId:winner,rationale:body.rationale||''});
  json(res,200,{conflict:listConflicts().find(c=>c.id===id)});
}

async function ask(req, res) {
  const body = await readBody(req); const question = requiredText(body.question,'question',1200);
  let recalled = [];
  if (process.env.MEMORAX_API_KEY) {
    try { recalled = await memoraxSearch(question, body.agentId || 'agent-strategy'); }
    catch (e) { audit('memorax.search.failed','external','memorax','system',{message:e.message}); }
  }
  const local = getMemories(new URLSearchParams()).filter(m=>m.status==='active' && canRead(body.agentId || 'agent-strategy',m));
  const terms = question.toLowerCase().split(/[\s，。？！、,?!]+/).filter(w=>w.length>1);
  const localMatches = local.map(m=>({ ...m, localScore:terms.filter(t=>m.content.toLowerCase().includes(t)).length })).filter(m=>m.localScore>0).sort((a,b)=>b.localScore-a.localScore).slice(0,5);
  const refs = unique([...localMatches.map(m=>({id:m.id,content:m.content,source:m.sourceLabel,provider:'local'})),...recalled.flatMap(hit=>local.filter(m=>m.content===hit.memory).map(m=>({id:m.id,content:m.content,source:m.sourceLabel,provider:'memorax'})))]).slice(0,6);
  const answer = await generateAnswer(question, refs, body.agentId || 'agent-strategy');
  audit('answer.generated','answer',randomUUID(),'user',{question,refs:refs.map(x=>x.id),provider:process.env.MODEL_API_KEY?'model':'demo'});
  json(res,200,{answer,refs,provider:process.env.MODEL_API_KEY?'model':'demo',memoryProvider:process.env.MEMORAX_API_KEY?'memorax+local':'local-demo'});
}
function canRead(agentId,memory) { return memory.scope==='core' || memory.domain==='shared' || memory.agentId===agentId || memory.sensitivity==='team'; }

async function generateAnswer(question, refs, agentId) {
  if (!process.env.MODEL_API_KEY) {
    return refs.length ? `根据目前可用的记忆，我找到 ${refs.length} 条相关依据：${refs.map(r=>`“${r.content}”`).join('；')}。你可以在右侧查看来源并继续修正。` : '当前没有找到可用的相关记忆。你可以先让负责调研的 Agent 记录带来源的结论，再重新提问。';
  }
  const base = (process.env.MODEL_BASE_URL || 'https://cn.affordablerouter.com/v1').replace(/\/$/,'');
  const response = await fetch(`${base}/chat/completions`, { method:'POST', headers:{'Authorization':`Bearer ${process.env.MODEL_API_KEY}`,'Content-Type':'application/json'}, body:JSON.stringify({ model:process.env.MODEL_NAME||'gpt-6.2-astra', temperature:0.25, messages:[{role:'system',content:`你是多 Agent 记忆网络中的协作 Agent ${agentId}。只根据提供的有效记忆回答；区分事实和推测；证据不足时明确说不知道。回答简洁，引用记忆 ID。`},{role:'user',content:`问题：${question}\n\n有效记忆：\n${refs.map(r=>`[${r.id}] ${r.content}`).join('\n')||'无'}`}], max_tokens:600}) });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error?.message || `Model provider HTTP ${response.status}`),{status:502});
  return data.choices?.[0]?.message?.content || '模型未返回文本内容。';
}

async function memoraxAdd({content,agentId,sessionId}) {
  const base=(process.env.MEMORAX_BASE_URL||'https://platform.memoraxai.com').replace(/\/$/,'');
  const response=await fetch(`${base}/v1/memories/add`,{method:'POST',headers:{'Authorization':`Token ${process.env.MEMORAX_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({user_id:process.env.MEMORAX_USER_ID||'memory-network-demo',async_mode:true,content_type:'work',mode:'default',agent_id:agentId,app_id:'memorax-memory-network',session_id:sessionId,metadata:{source:'memorax-memory-network'},messages:[{role:'user',content,timestamp:-1}]})});
  const data=await response.json(); if(!response.ok||data.success===false) throw Object.assign(new Error(data.error?.message||data.error||`MemoraX Add HTTP ${response.status}`),{status:502});
  const taskId=data.data?.task_id||null;
  if(!taskId) throw Object.assign(new Error('MemoraX Add returned no task_id'),{status:502});
  let status='accepted';
  for(let attempt=0;attempt<8;attempt++){
    await new Promise(resolve=>setTimeout(resolve,750));
    const poll=await fetch(`${base}/v1/memories/add/status/${encodeURIComponent(taskId)}`,{headers:{'Authorization':`Token ${process.env.MEMORAX_API_KEY}`}});
    const result=await poll.json();
    if(!poll.ok) throw Object.assign(new Error(result.error?.message||`MemoraX status HTTP ${poll.status}`),{status:502});
    if(result.status==='success'){status='success';break;}
    if(result.status==='failed') throw Object.assign(new Error(result.error||'MemoraX memory processing failed'),{status:502});
  }
  return {taskId,status};
}
async function memoraxSearch(query,agentId) {
  const base=(process.env.MEMORAX_BASE_URL||'https://platform.memoraxai.com').replace(/\/$/,'');
  const response=await fetch(`${base}/v1/memories/search`,{method:'POST',headers:{'Authorization':`Token ${process.env.MEMORAX_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({user_id:process.env.MEMORAX_USER_ID||'memory-network-demo',query,mode:'fast',output_mode:'summary',top_k:5})});
  const data=await response.json(); if(!response.ok||data.success===false) throw new Error(data.error?.message||data.error||`MemoraX Search HTTP ${response.status}`);
  return (data.data?.data||[]).map(x=>({id:x.id,memory:x.memory,agent_id:x.agent_id,score:x.score}));
}

function getSettings() {
  const env={ memoryConfigured:Boolean(process.env.MEMORAX_API_KEY), modelConfigured:Boolean(process.env.MODEL_API_KEY), modelName:process.env.MODEL_NAME||'gpt-6.2-astra', memoraUserId:process.env.MEMORAX_USER_ID||'memory-network-demo' };
  const demo=db.prepare("SELECT value FROM settings WHERE key='demo-mode'").get();
  return { ...env, demoMode:demo?.value==='true' };
}
async function saveSettings(req,res) { const body=await readBody(req); const mode=body.demoMode===true?'true':'false'; db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('demo-mode',mode); audit('settings.updated','settings','demo-mode','user',{demoMode:mode==='true'}); json(res,200,getSettings()); }

function seedIfEmpty() {
  if (db.prepare('SELECT COUNT(*) n FROM memories').get().n) return;
  const now=Date.now();
  const seeds=[
    ['M-101','core','project','decision','团队将作品定位为“可治理的多 Agent 记忆网络”，交接协议是主线，记忆编辑与遗忘是治理层。','agent-strategy','队伍共识',-86400000,'active','team',0.98],
    ['M-102','core','project','constraint','任何回答必须能展示有效记忆来源；源记忆改动后，依赖它的摘要不得继续标为有效。','agent-strategy','架构决策',-72000000,'active','team',0.96],
    ['M-103','domain','research','finding','评审重点包括交接摘要压缩质量、引用可回溯性，以及冲突发现与裁决过程。','agent-research','赛题拆解',-60000000,'active','team',0.93],
    ['M-104','domain','delivery','plan','首轮演示只做三个 Agent、一次交接、一个冲突和一次源记忆修改，先保证闭环可重复。','agent-delivery','实现计划',-36000000,'active','team',0.95],
    ['M-105','domain','research','finding','本产品的“删除证明”只覆盖应用侧记录、派生摘要和依赖状态；平台远端删除能力需以官方 API 实际支持为准。','agent-research','技术边界核对',-18000000,'active','team',0.99],
    ['M-106','domain','strategy','decision','演示任务选为“制定路演方案”：调研 Agent 给出评审依据，策略 Agent 接手产出方案，交付 Agent 形成下一步清单。','agent-strategy','场景设计',-9000000,'active','team',0.91],
    ['M-107','domain','research','finding','接手 Agent 必须读取交接摘要引用的源记忆，不能只读取复制进摘要的自由文本。','agent-research','协议规则',-6000000,'active','team',0.94],
    ['M-108','domain','delivery','plan','可用数据须区分预置历史与现场新增，不能把演示种子伪装成实时实测。','agent-delivery','演示规范',-3600000,'active','team',0.99],
    ['M-109','domain','strategy','decision','答辩应先展示 Agent 交接与协作，让评委先看见记忆如何支撑跨 Agent 工作；治理放在后续验证。','agent-strategy','策略 Agent 主张 A',-2400000,'active','team',0.82],
    ['M-110','domain','delivery','decision','答辩应先展示用户修改或撤回记忆后的影响，让评委先看见用户控制权；Agent 交接作为后续场景。','agent-delivery','交付 Agent 主张 B',-1800000,'active','team',0.86]
  ];
  const insert=db.prepare('INSERT INTO memories (id,scope,domain,type,content,source_agent,source_label,created_at,updated_at,status,sensitivity,confidence,version,memorax_status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  for(const s of seeds){const created=new Date(now+s[7]).toISOString();insert.run(s[0],s[1],s[2],s[3],s[4],s[5],s[6],created,created,s[8],s[9],s[10],1,'seed');}
  const edges=[['M-103','M-104','supports'],['M-102','M-104','constraint'],['M-105','M-104','boundary'],['M-101','M-104','scope'],['M-101','H-201','handoff-reference'],['M-105','H-201','handoff-reference'],['M-109','C-301','conflict-source'],['M-110','C-301','conflict-source'],['M-103','H-201','handoff-reference'],['M-102','H-201','handoff-reference'],['M-106','H-201','handoff-reference'],['M-103','M-109','derived'],['M-107','M-109','derived'],['M-106','M-110','derived']];
  for(const [from,to,relation] of edges) db.prepare('INSERT INTO edges(id,from_id,to_id,relation,created_at) VALUES(?,?,?,?,?)').run(randomUUID(),from,to,relation,new Date(now-1200000).toISOString());
  db.prepare('INSERT INTO handoffs VALUES(?,?,?,?,?,?,?,?,?,?)').run('H-201','agent-research','agent-strategy','赛题证据 → 方案决策','T5 与 T7 的融合点是记忆引用关系：交接摘要引用源记忆，源记忆变化必须让摘要失效或重建。当前建议先做有限依赖图，避免把项目扩成通用知识图谱。',JSON.stringify(['平台级主动删除能力仍需 API 实测确认']),JSON.stringify(['策略 Agent 基于评审点形成一页方案','交付 Agent 将方案拆成可验收任务']),JSON.stringify(['M-101','M-102','M-103','M-105','M-106']),'active',new Date(now-1500000).toISOString());
  db.prepare('INSERT INTO conflicts VALUES(?,?,?,?,?,?,?,?,?,?)').run('C-301','答辩开场应先突出 Agent 协作还是用户治理？','M-109','M-110','open',null,null,null,new Date(now-3000000).toISOString(),null);
  audit('demo.seeded','workspace','memory-network','system',{seedCount:seeds.length,label:'预置历史，仅用于首次演示'});
}
function addEdge(from,to,relation){ if(!db.prepare('SELECT id FROM memories WHERE id=?').get(from)) return; if(!entitySummary(to)) return; if(db.prepare('SELECT id FROM edges WHERE from_id=? AND to_id=? AND relation=?').get(from,to,relation))return; db.prepare('INSERT INTO edges(id,from_id,to_id,relation,status,created_at) VALUES(?,?,?,?,?,?)').run(randomUUID(),from,to,relation,'active',new Date().toISOString()); }
function audit(action,type,id,actor,detail){ db.prepare('INSERT INTO audit VALUES(?,?,?,?,?,?,?)').run(randomUUID(),action,type,id,actor,JSON.stringify(detail),new Date().toISOString()); }
function parseAudit(row){return {...row,detail:JSON.parse(row.detail)}}
function requiredText(v,key,max){if(typeof v!=='string'||!v.trim())throw Object.assign(new Error(`${key} is required`),{status:400});if(v.length>max)throw Object.assign(new Error(`${key} must be ${max} characters or fewer`),{status:400});return v.trim()}
function clean(v,max){return String(v??'').replace(/[\u0000-\u001f]/g,' ').trim().slice(0,max)}
function unique(items){const seen=new Set();return items.filter(x=>{const key=x.id+':'+x.content;if(seen.has(key))return false;seen.add(key);return true})}
async function readBody(req){let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>1024*1024)throw Object.assign(new Error('Request body too large'),{status:413})}try{return raw?JSON.parse(raw):{}}catch{throw Object.assign(new Error('Invalid JSON body'),{status:400})}}
function json(res,status,value){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value))}
function applyHeaders(res){res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:")}
function serveStatic(urlPath,res){if(urlPath==='/favicon.ico'){res.writeHead(204).end();return}let target=path.resolve(publicDir,`.${decodeURIComponent(urlPath==='/'?'/index.html':urlPath)}`);if(!target.startsWith(publicDir)){res.writeHead(403).end();return}if(!existsSync(target)){res.writeHead(404).end('Not found');return}const ext=path.extname(target);const types={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml'};res.writeHead(200,{'Content-Type':types[ext]||'application/octet-stream','Cache-Control':'no-store'});res.end(readFileSync(target))}
function loadEnv(file){if(!existsSync(file))return;for(const line of readFileSync(file,'utf8').split(/\r?\n/)){const m=line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);if(!m||m[1] in process.env)continue;let value=m[2];if((value.startsWith('"')&&value.endsWith('"'))||(value.startsWith("'")&&value.endsWith("'")))value=value.slice(1,-1);process.env[m[1]]=value}}
