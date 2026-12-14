// TELA Web UI - local control panel for the tela binary.
// Zero dependencies. Binds loopback only. Runs tela as a child process and
// streams its stderr (where tela reports everything) to the browser over SSE.
'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile, execFileSync } = require('child_process');

// ------------------------------------------------------------------ locations
// This UI can live anywhere: inside the tela checkout, or in a folder you send
// to a friend. Everything about the host (tela install, models, outputs) is
// discovered at boot and can be re-pointed at runtime; the answers live in a
// per-machine config so the shipped folder stays portable.
const APP_DIR = __dirname;
const DATA_DIR = process.env.TELA_UI_DATA || path.join(process.env.LOCALAPPDATA || os.homedir(), 'TelaUI');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const STATS_FILE = path.join(DATA_DIR, 'ui-stats.json');
const SELF_FILE = path.join(APP_DIR, 'version.json');

let CONFIG = {};
try { CONFIG = readJson(CONFIG_FILE) || {}; } catch (_) { CONFIG = {}; }

function saveConfig() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(CONFIG, null, 2), 'utf8');
  } catch (e) { console.error('[config] save failed: ' + e.message); }
}

// ---------------------------------------------------------------- prompt helper
// MiniMax-H3 wants a six-section brief (subject_definitions / summary /
// retention_analysis / detailed_description / overall_soundscape /
// non_diegetic_music). A local OpenAI-compatible endpoint does the rewriting
// when one is configured; otherwise we lay out the same skeleton so the user
// still gets the structure without any model at all.
function polishSystem(shots, longTake, secs) {
  const shotsN = Math.max(1, Number(shots) || 3);
  const totalS = Number(secs) > 0 ? Number(secs) : 3;
  const eachS = (Math.round((totalS / shotsN) * 10) / 10).toFixed(1);
  const detailRule = longTake
    ? '4. detailed_description 只写 1 个镜头：[Shot 1] 0.0-' + totalS + 's: 描述，一镜到底，禁止切镜、禁止插入特写。'
    : '4. detailed_description 写 ' + shotsN + ' 个镜头，时间轴连续不重叠：[Shot 1] 0.0-' + eachS + 's: 描述。每行写清景别、主体动作、镜头运动、环境与光；相邻镜头不要重复同一景别。';
  const base = [
  '你是 MiniMax-H3（海螺 H3）视频提示词编译器的前端。把用户的一句话需求改写成官方六段式提示词。',
  '必须严格按顺序输出这六个段落标题（英文原样，带冒号，不带 markdown 井号）：',
  'subject_definitions', 'summary', 'retention_analysis', 'detailed_description', 'overall_soundscape', 'non_diegetic_music',
  '规则：',
  '1. subject_definitions 每个可追踪对象一行，写成 <Picture 1> / <Video 1> / <Subject 1> 这样的标签并说明它指代什么；没有参考素材时只写 <Subject 1>。',
  '2. summary 一句话概括整条片子。</p>',
  '3. retention_analysis 每个参考标签一行，给出保留/可改/弱参考的判定和一句理由。',
  detailRule,
  '5. overall_soundscape 写环境声与动作声，台词用 <d>[语言] 台词</d> 包裹。',
  '6. non_diegetic_music 只写配乐；没有就写 None。',
  '7. 基调默认是安静的回忆录：生活化细节、克制的肢体语言、自然或阴天光；不要英雄式构图、不要甩镜/变速、不要光斑。',
  '直接输出六段正文，不要解释。',
  ];
  return base.join('\n');
}

const POLISH_SYSTEM = polishSystem(3, false, 3);

function templatePrompt(brief, mode, refs, shots, longTake, secs) {
  const n = Math.max(1, Number(shots) || 2);
  const total = Number(secs) > 0 ? Number(secs) : n * 2;
  const each = total / n;
  const fmt = (v) => (Math.round(v * 10) / 10).toFixed(1);
  const picture = mode === 'i2v' ? '首帧' : mode === 'r2i' ? '参考图' : '画面参考';
  const lines = [];
  lines.push('subject_definitions:');
  lines.push('<Subject 1>: ' + brief + ' —— 全片唯一的主角/主体。');
  if (refs > 0) lines.push('<Picture 1>: 用户提供的' + picture + '，只负责外观与构图，不转移其中的人物身份。');
  lines.push('');
  lines.push('summary:');
  lines.push(brief);
  lines.push('');
  lines.push('retention_analysis:');
  lines.push('<Subject 1>: 保留 —— 主角的外形与气质要在每个镜头保持一致。');
  if (refs > 0) lines.push('<Picture 1>: 弱参考 —— 只借它的光线与色调，不改变主体。');
  lines.push('');
  lines.push('detailed_description:');
  if (longTake) {
    lines.push('[Shot 1] 0.0-' + fmt(total) + 's: 一镜到底（不切），' + brief + '；单一平滑运镜（缓推 / 跟拍 / 环绕），动作连续不断。');
  } else {
    for (let i = 0; i < n; i++) {
      const a = fmt(each * i);
      const b = fmt(each * (i + 1));
      const hint = i === 0
        ? '中景，交代环境与光，主体进入动作，镜头缓慢推进。'
        : i === n - 1
          ? '近景，动作与表情落点，镜头停稳。'
          : '换一个景别，写清一个主体动作，镜头保持运动。';
      lines.push('[Shot ' + (i + 1) + '] ' + a + '-' + b + 's: ' + hint);
    }
  }
  lines.push('');
  lines.push('overall_soundscape:');
  lines.push('环境声：' + brief + '所处空间的自然环境音。');
  lines.push('动作声：与主体动作同步的细微声响。');
  lines.push('');
  lines.push('non_diegetic_music:');
  lines.push('None');
  return lines.join('\n');
}

async function polishPrompt(brief, mode, refs, shots, longTake, secs) {
  const llm = CONFIG.llm || {};
  const baseUrl = (llm.baseUrl || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '');
  const model = llm.model || 'qwen2.5:7b';
  const body = {
    model,
    temperature: 0.7,
    messages: [
      { role: 'system', content: polishSystem(shots, longTake, secs) },
      { role: 'user', content: '模式：' + mode + '；参考素材数量：' + refs + '；时长：' + (secs || 3) + ' 秒；镜头数：' + (longTake ? '1（长镜头）' : (shots || 3)) + '。需求：' + brief },
    ],
  };
  const headers = { 'Content-Type': 'application/json' };
  if (llm.apiKey) headers.Authorization = 'Bearer ' + llm.apiKey;
  let r;
  try {
    r = await fetch(baseUrl + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  } catch (e) {
    throw new Error('连不上提示词模型（' + baseUrl + '）：' + (e.name === 'TimeoutError' ? '超时' : e.message));
  }
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error('提示词模型返回 ' + r.status + '：' + t.slice(0, 160));
  }
  const j = await r.json();
  const text = (((j.choices || [])[0] || {}).message || {}).content || '';
  if (!text.trim()) throw new Error('提示词模型返回了空内容');
  return { ok: true, text: text.trim(), via: 'llm', model };
}
// ---------------------------------------------------------------- feedback relay
// Friends without a GitHub account still land in the repo's Issues: this machine
// holds a fine-grained token (Issues: write, that repo only) and posts for them.
// The token never ships inside app/ (the repo is public) - it is injected into
// the portable folder at packaging time from runtime\relay.json.
const RELAY_CANDIDATES = [path.join(APP_DIR, 'relay.json'), path.join(DATA_DIR, 'relay.json'), path.join(APP_DIR, '..', 'runtime', 'relay.json')];

function readRelay() {
  for (const f of RELAY_CANDIDATES) {
    try {
      if (!fs.existsSync(f)) continue;
      const j = readJson(f) || {};
      if (j.token && j.repo) return { token: String(j.token), repo: String(j.repo), file: f };
    } catch (_) {}
  }
  const tok = CONFIG.feedbackToken || '';
  const repo = CONFIG.updateRepo || readSelf().repo || '';
  if (tok && repo) return { token: String(tok), repo, file: CONFIG_FILE };
  return null;
}

function saveRelay(token, repo) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const body = JSON.stringify({ token: String(token || '').trim(), repo: String(repo || '').trim() }, null, 2);
  fs.writeFileSync(path.join(DATA_DIR, 'relay.json'), body, 'utf8');
  return path.join(DATA_DIR, 'relay.json');
}

const relayFailure = (status, txt) => {
  let message = 'GitHub 返回 ' + status;
  try {
    const j = JSON.parse(txt);
    if (j && j.message) message = j.message;
  } catch (_) {}
  const mk = (code, hint, extra) => ({ code, hint, message: message + (extra ? '（' + extra + '）' : '') });
  if (status === 401) return mk('bad-token', 'Token 无效或已过期：到 GitHub → Settings → Developer settings → Fine-grained tokens 重新生成，把 Issues 设为 Read and write。');
  if (status === 403) {
    if (/rate limit/i.test(message)) return mk('rate-limit', '触发 GitHub 限流，等几分钟再试。');
    if (/not accessible|Resource not accessible/i.test(message)) {
      return mk('scope', 'Token 没有这个仓库的 Issues 写权限：编辑 token → Repository access 勾选该仓库 → Permissions → Issues 改成 Read and write，保存后重新填一次。');
    }
    return mk('forbidden', 'GitHub 拒绝了这个请求（权限或组织策略）。');
  }
  if (status === 404) return mk('not-found', '仓库或 Issues 功能不可用：确认仓库名正确、Issues 已开启、token 的 Repository access 包含它。');
  if (status === 410) return mk('issues-off', '这个仓库关掉了 Issues，去仓库 Settings 里打开。');
  if (status === 422) return mk('invalid', '提交内容被 GitHub 判为不合法（标题或正文为空、标签不存在等）。');
  if (status === 429) return mk('rate-limit', '提交太频繁，稍后再试。');
  return mk('http-' + status, '把这条错误截图发给作者即可。');
};

async function probeRelay() {
  const relay = readRelay();
  if (!relay) return { ok: false, configured: false, code: 'no-token', message: '这台机器没有配置反馈通道（缺 token）', hint: '作者发布时会把 token 打包进来；自己用的话可以在设置里填。' };
  const call = async (url) => {
    const r = await fetch(url, {
      headers: { Authorization: 'Bearer ' + relay.token, Accept: 'application/vnd.github+json', 'User-Agent': 'tela-ui' },
    });
    return { status: r.status, text: await r.text() };
  };
  try {
    const repo = await call('https://api.github.com/repos/' + relay.repo);
    if (repo.status !== 200) {
      const info = relayFailure(repo.status, repo.text);
      return { ok: false, configured: true, repo: relay.repo, status: repo.status, code: info.code, message: info.message, hint: info.hint };
    }
    const issues = await call('https://api.github.com/repos/' + relay.repo + '/issues?per_page=1');
    if (issues.status !== 200) {
      const info = relayFailure(issues.status, issues.text);
      return { ok: false, configured: true, repo: relay.repo, status: issues.status, code: info.code, message: info.message, hint: info.hint };
    }
    const j = JSON.parse(issues.text);
    return { ok: true, configured: true, repo: relay.repo, readable: Array.isArray(j), openIssues: Array.isArray(j) ? j.length : 0 };
  } catch (e) {
    return { ok: false, configured: true, repo: relay.repo, code: 'network', message: '连不上 api.github.com：' + e.message + causeOf(e), hint: '检查网络或代理；公司网络可能屏蔽了 GitHub API。' };
  }
}

// undici hides the real reason in err.cause (ECONNRESET / ENOTFOUND / bad certificate).
function causeOf(e) {
  const c = e && e.cause;
  const code = c && (c.code || c.errno);
  return code ? '（' + code + '）' : '';
}

const RELAY_SENT = [];

async function postIssue(title, body) {
  const relay = readRelay();
  if (!relay) { const e = new Error('反馈通道还没配置（缺 token）'); e.status = 409; throw e; }
  const now = Date.now();
  while (RELAY_SENT.length && now - RELAY_SENT[0] > 3600 * 1000) RELAY_SENT.shift();
  if (RELAY_SENT.length >= 20) { const e = new Error('这台机器一小时内提交太多（上限 20 条），稍后再试'); e.status = 429; throw e; }
  let r;
  try {
    r = await fetch('https://api.github.com/repos/' + relay.repo + '/issues', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + relay.token,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'tela-ui',
      },
      body: JSON.stringify({ title: String(title).slice(0, 200), body: String(body).slice(0, 20000), labels: ['feedback'] }),
    });
  } catch (err) {
    const e = new Error('连不上 api.github.com：' + err.message + causeOf(err));
    e.status = 502; e.code = 'network';
    e.hint = '检查网络或代理；公司网络可能屏蔽了 GitHub API。';
    throw e;
  }
  const txt = await r.text();
  if (!r.ok) {
    const info = relayFailure(r.status, txt);
    const e = new Error(info.message);
    e.status = 502;
    e.code = info.code;
    e.hint = info.hint;
    throw e;
  }
  const j = JSON.parse(txt);
  RELAY_SENT.push(now);
  return { ok: true, number: j.number, url: j.html_url, via: 'relay', repo: relay.repo };
}
const isDir = (p) => { try { return !!p && fs.statSync(p).isDirectory(); } catch (_) { return false; } };
const isFile = (p) => { try { return !!p && fs.statSync(p).isFile(); } catch (_) { return false; } };

function versionOf(name) {
  const m = /v?(\d+(?:\.\d+){0,3})/i.exec(String(name || ''));
  return m ? m[1].split('.').map(Number).concat([0, 0, 0]).slice(0, 3) : [0, 0, 0];
}
function newer(a, b) {
  const x = versionOf(a), y = versionOf(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

function looksLikeSourceTree(root) {
  try {
    const hasCMake = isFile(path.join(root, 'CMakeLists.txt'))
      || isFile(path.join(root, 'native', 'CMakeLists.txt'));
    const hasSources = isDir(path.join(root, 'native', 'src')) || isDir(path.join(root, 'src'));
    const hasRepoBits = isFile(path.join(root, 'install.ps1')) || isDir(path.join(root, 'docs'));
    return hasCMake && hasSources && hasRepoBits;
  } catch (_) { return false; }
}

// A checkout usually has its binary under build/ rather than bin/.
function findBuiltExe(root) {
  const spots = [
    ['build', 'bin'], ['build', 'Release'], ['build', 'RelWithDebInfo'],
    ['build', 'Debug'], ['build', 'bin', 'Release'], ['out', 'bin'],
  ];
  for (const parts of spots) {
    const p = path.join(root, ...parts, 'tela.exe');
    if (isFile(p)) return p;
  }
  for (const dir of ['build', 'out']) {
    const base = path.join(root, dir);
    if (!isDir(base)) continue;
    try {
      const stack = [[base, 0]];
      while (stack.length) {
        const [d, depth] = stack.pop();
        const exe = path.join(d, 'tela.exe');
        if (isFile(exe)) return exe;
        if (depth >= 3) continue;
        for (const name of fs.readdirSync(d)) {
          const sub = path.join(d, name);
          try { if (isDir(sub) && name !== 'CMakeFiles' && name !== '_deps') stack.push([sub, depth + 1]); } catch (_) {}
        }
      }
    } catch (_) {}
  }
  return null;
}

// Windows filenames are case-insensitive, so the desktop shell's own Tela.exe
// answers a "tela.exe" lookup — and with ELECTRON_RUN_AS_NODE it even replies to
// `--version` with the node version. Never treat ourselves as the engine.
function isOurOwnExe(p) {
  try {
    if (!p) return false;
    const a = path.resolve(p).toLowerCase();
    if (a === path.resolve(process.execPath).toLowerCase()) return true;
    // the shell binary sits next to the bundle as Tela.exe; a real engine never does
    if (a === path.resolve(path.dirname(process.execPath), 'tela.exe').toLowerCase()) return true;
  } catch (_) {}
  return false;
}

function findTelaExe(root) {
  if (!root) return null;
  // People unpack the release zip anywhere: sometimes as runtime/current,
  // sometimes as a bare folder whose root already holds bin/tela.exe.
  const direct = [
    path.join(root, 'bin', 'tela.exe'),
    path.join(root, 'tela.exe'),
    path.join(root, 'runtime', 'current', 'bin', 'tela.exe'),
  ];
  for (const p of direct) if (isFile(p) && !isOurOwnExe(p)) return p;
  // A source checkout keeps its binary under build/ instead of bin/.
  const built = findBuiltExe(root);
  if (built) return built;
  // "…\bin\tela.exe" was itself picked: use the parent as the root.
  if (path.basename(root).toLowerCase() === 'bin' && isFile(path.join(root, 'tela.exe')) && !isOurOwnExe(path.join(root, 'tela.exe'))) {
    return path.join(root, 'tela.exe');
  }
  const vers = path.join(root, 'runtime', 'versions');
  if (isDir(vers)) {
    const dirs = fs.readdirSync(vers).filter((n) => isDir(path.join(vers, n))).sort((a, b) => (newer(a, b) ? -1 : 1));
    for (const d of dirs) {
      const exe = path.join(vers, d, 'bin', 'tela.exe');
      if (isFile(exe) && !isOurOwnExe(exe)) return exe;
    }
  }
  // One level down, e.g. "tela-v0.5.18\bin\tela.exe" or "release\bin\tela.exe".
  try {
    for (const d of fs.readdirSync(root)) {
      const sub = path.join(root, d);
      if (!isDir(sub)) continue;
      const exe = path.join(sub, 'bin', 'tela.exe');
      if (isFile(exe)) return exe;
    }
  } catch (_) { /* unreadable root: treat as not found */ }
  return null;
}

// One bounded sweep for people whose folders live somewhere unusual (D:\AI\...).
// Depth-limited, budget-limited, and it skips the places that only waste time.
function scanDiskFor() {
  const found = { engine: [], models: [] };
  const seen = new Set();
  const skip = /^(\\\.bin|system volume information|windows|program files|program files \(x86\)|programdata|appdata|node_modules|\.git|\.cache|venv|site-packages|temp|tmp|\\.~)/i;
  const deadline = Date.now() + 25000;
  let visited = 0;
  const push = (kind, dir) => { if (!seen.has(kind + dir)) { seen.add(kind + dir); found[kind].push(dir); } };
  const walk = (dir, depth, maxDepth) => {
    if (visited > 80000 || Date.now() > deadline) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    visited++;
    try {
      if (isFile(path.join(dir, 'bin', 'tela.exe')) || isFile(path.join(dir, 'runtime', 'current', 'bin', 'tela.exe'))) push('engine', dir);
    } catch (_) {}
    try { if (looksLikeModelRoot(dir)) push('models', dir); } catch (_) {}
    if (depth >= maxDepth) return;
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      if (skip.test(e.name) || e.name.startsWith('$') || e.name.startsWith('.')) continue;
      walk(path.join(dir, e.name), depth + 1, maxDepth);
    }
  };
  const drives = [];
  for (const L of 'CDEFGHIJKLMNOPQRSTUVWXYZ') { const r = L + ':\\\\'; if (isDir(r)) drives.push(r); }
  for (const r of drives) {
    walk(r, 0, 4);
  }
  for (const k of ['engine', 'models']) found[k] = found[k].slice(0, 12);
  return found;
}
// Cheap, bounded probing: only the places people actually unpack tela.
function probeRoots() {
  const home = process.env.USERPROFILE || os.homedir();
  const seeds = [
    CONFIG.telaRoot,
    process.env.TELA_ROOT,
    path.resolve(APP_DIR, '..'),          // UI shipped inside the checkout
    path.resolve(APP_DIR, '..', '..'),
    path.join(home, 'Desktop', 'Tela'),
    path.join(home, 'Tela'),
    path.join(home, 'Documents', 'Tela'),
    path.join(home, 'Downloads', 'Tela'),
    'C:\\Tela', 'D:\\Tela', 'E:\\Tela',
  ];
  const seen = new Set();
  const hits = [];
  for (const seed of seeds) {
    if (!seed || seen.has(seed)) continue;
    seen.add(seed);
    const exe = findTelaExe(seed);
    if (exe) hits.push({ root: seed, exe });
  }
  return hits;
}

function looksLikeModelRoot(dir) {
  return isDir(dir) && (isDir(path.join(dir, 'diffusion_models')) || isDir(path.join(dir, 'text_encoders')) ||
    isDir(path.join(dir, 'vae')) || isDir(path.join(dir, 'loras')));
}

// A flat folder full of safetensors is normalised into a model root made of
// hard links, which is what tela's TELA_MODELS expects.
function classifySafetensor(name, sizeBytes) {
  const n = name.toLowerCase();
  const mb = sizeBytes ? sizeBytes / 1048576 : 0;
  if (/qwen3vl|text_encoder|t5xxl|umt5/.test(n)) return 'text_encoders';
  if (/vae/.test(n)) return 'vae';
  // A full MiniMax-H3 checkpoint is >= 5 GB, a LoRA is <= 2.5 GB. Trust size
  // first: real filenames are too creative to classify by wording alone.
  if (mb >= 2500) return 'diffusion_models';
  if (mb > 0) return 'loras';
  if (/(ref2va|fl2va|fl2v|r2v|image|dit|h3)/.test(n) && /(int4|int8|fp8|fp16|bf16|nvfp4)/.test(n)) {
    return 'diffusion_models';
  }
  if (/lora|turbo|step\d|realism|style|orbit|cinem/.test(n)) return 'loras';
  if (/(ref2va|fl2va|fl2v|r2v|dit|h3)/.test(n)) return 'diffusion_models';
  return null;
}

function bindFlatModels(src, force) {
  const target = path.join(DATA_DIR, 'modelroot');
  let linked = 0, skipped = 0;
  const walk = (dir, depth) => {
    if (depth > 2) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full, depth + 1); continue; }
      if (!/\.safetensors$/i.test(e.name)) continue;
      let size = 0;
      try { size = fs.statSync(full).size; } catch (_) { }
      const slot = classifySafetensor(e.name, size);
      if (!slot) { skipped++; continue; }
      const dest = path.join(target, slot, e.name);
      if (isFile(dest) && !force) { linked++; continue; }
      try {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (isFile(dest)) fs.unlinkSync(dest);
        try { fs.linkSync(full, dest); } catch (_) { fs.copyFileSync(full, dest); }
        linked++;
      } catch (err) { skipped++; }
    }
  };
  walk(src, 0);
  return { root: target, linked, skipped };
}

function probeModelDirs(root) {
  const home = process.env.USERPROFILE || os.homedir();
  const picked = Array.isArray(CONFIG.models) ? CONFIG.models : (CONFIG.models ? [CONFIG.models] : []);
  const seeds = [
    ...picked,
    process.env.TELA_MODELS,
    root && path.join(root, 'runtime', 'models'),
    root && path.join(root, 'models'),
    path.join(home, '.tela', 'models'),
    path.join(home, 'Documents', 'ComfyUI', 'models'),
    path.join(home, 'ComfyUI', 'models'),
    'D:\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI\\models',
    'D:\\Comfy-Desktop\\ComfyUI-Shared\\models',
    'C:\\ComfyUI\\models', 'D:\\ComfyUI\\models', 'E:\\ComfyUI\\models',
  ];
  const out = [];
  const seen = new Set();
  for (const s of seeds) {
    if (!s || seen.has(s) || !isDir(s)) continue;
    seen.add(s);
    if (looksLikeModelRoot(s)) out.push(s);
    else if (fs.readdirSync(s).some((n) => /\.safetensors$/i.test(n))) out.push(s);
  }
  return out;
}

let ENV = {};
let MODELS = '';
let OUTPUTS = '';
let INPUTS = '';
let LOGS = '';
let CACHE = '';
let RUNTIME = '';

// Anything that would otherwise escape as an unhandled rejection lands here.
// The rule for this app: a UI backend that dies because one file was locked is
// worse than a UI backend that logs the error and keeps the window alive.
function noteError(where, e) {
  const msg = new Date().toISOString() + ' [' + where + '] '
    + ((e && e.stack) || String(e)) + '\n';
  try {
    if (LOGS) { fs.mkdirSync(LOGS, { recursive: true }); fs.appendFileSync(path.join(LOGS, 'ui-error.log'), msg); }
  } catch (_) {}
  try { console.error('[tela-ui] ' + where + ': ' + ((e && e.message) || e)); } catch (_) {}
}
let CURRENT = '';
let VERSIONS = '';
let TELA = '';
let UPDATE_PS1 = '';
let ENV_LAYOUT = 'none';
let PROMPT_DIR = '';
let ALIAS_DIR = '';

// Several installs of ComfyUI (a Shared tree plus one under Installs) each hold
// part of the weights. Build one folder whose slots link every source entry, so
// the engine sees all of them at once without copying gigabytes around.
// Several model folders (a ComfyUI install plus its shared folder is the common
// case) are combined into one view by junctioning each slot to the folder that
// holds the most weights. Per-file links cannot work here: a hard link needs the
// same volume and a junction only works for directories, so "link every file"
// silently produced empty folders.
function mergeModelRoots(roots) {
  const target = path.join(DATA_DIR, 'modelroot');
  const slots = ['diffusion_models', 'text_encoders', 'vae', 'loras', 'refmods'];
  try { fs.mkdirSync(target, { recursive: true }); } catch (_) { return target; }
  // Weights live in the ComfyUI folder itself - never a `tela\` subfolder. Rank a
  // candidate by how many MiniMax files it holds, then by tela-loadable ones.
  const score = (dir) => {
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => /\.(safetensors|gguf|ckpt|pt)$/i.test(n)); } catch (_) { return { minimax: -1, tela: -1, all: -1 }; }
    let tela = 0;
    let minimax = 0;
    for (const n of names) {
      if (/minimax/i.test(n)) minimax++;
      if (checkpointFormat(path.join(dir, n)) === 'tela') tela++;
    }
    return { minimax, tela, all: names.length };
  };
  for (const slot of slots) {
    let best = '';
    let bestScore = null;
    for (const r of roots) {
      const dir = path.join(r, slot);
      const sc = score(dir);
      if (sc.all <= 0) continue;
      const better = !bestScore
        || sc.minimax > bestScore.minimax
        || (sc.minimax === bestScore.minimax && sc.tela > bestScore.tela)
        || (sc.minimax === bestScore.minimax && sc.tela === bestScore.tela && sc.all > bestScore.all);
      if (better) { bestScore = sc; best = dir; }
    }
    if (!best) continue;
    const dest = path.join(target, slot);
    // A junction whose target disappeared (weights deleted, or a legacy
    // `...\diffusion_models\tela` folder) would silently hide every model.
    let keep = false;
    try {
      const cur = path.resolve(path.dirname(dest), fs.readlinkSync(dest));
      if (fs.existsSync(cur)) {
        const cs = score(cur);
        keep = cs.all > 0 && cs.minimax >= bestScore.minimax && cs.tela >= bestScore.tela;
      }
    } catch (_) {
      keep = false;
    }
    if (!keep && fs.existsSync(dest)) {
      try { fs.rmdirSync(dest); } catch (_) { try { fs.unlinkSync(dest); } catch (__) {} }
    }
    if (!fs.existsSync(dest)) { try { fs.symlinkSync(best, dest, 'junction'); } catch (_) {} }
  }
  return target;
}
// Pick the ComfyUI/tela root that really holds MiniMax-H3 weights instead of
// gluing several roots together with junctions under %LOCALAPPDATA%. tela takes
// one models folder; every extra root we used to link in only contributed
// unrelated checkpoints, so the link farm bought nothing but confusion (and a
// C: entry that made it look like the weights had been copied).
function pickModelRoot(roots) {
  const h3In = (r) => {
    try {
      return fs.readdirSync(path.join(r, 'diffusion_models'))
        .filter((n) => /\.(safetensors|gguf|ckpt|pt)$/i.test(n) && /minimax|h3/i.test(n)).length;
    } catch (_) { return 0; }
  };
  const slots = (r) => ['text_encoders', 'vae', 'loras'].filter((s) => {
    try { return fs.readdirSync(path.join(r, s)).some((n) => /\.(safetensors|pt|bin)$/i.test(n)); } catch (_) { return false; }
  }).length;
  const ranked = roots.filter((d) => looksLikeModelRoot(d))
    .map((d) => ({ d, h3: h3In(d), slots: slots(d) }))
    .sort((a, b) => (b.h3 - a.h3) || (b.slots - a.slots) || (b.d.length - a.d.length));
  return ranked.length ? ranked[0].d : '';
}

function resolveEnv() {
  const roots = probeRoots();
  const root = CONFIG.telaRoot && isFile(findTelaExe(CONFIG.telaRoot)) ? CONFIG.telaRoot : (roots[0] && roots[0].root) || '';
  const exe = root ? findTelaExe(root) : '';
  // Bare release root (…in	ela.exe) has no runtime/ folder: keep everything beside the exe.
  const bareRoot = exe && path.basename(root || '') && path.dirname(path.dirname(exe)) === path.resolve(root || '');
  RUNTIME = bareRoot ? path.join(DATA_DIR, 'runtime') : (root ? path.join(root, 'runtime') : path.join(DATA_DIR, 'runtime'));
  CURRENT = path.join(RUNTIME, 'current');
  VERSIONS = path.join(RUNTIME, 'versions');
  TELA = exe || '';
  // The updater can live beside the app (portable bundle ships deploy\update.ps1),
  // in the engine checkout, or in the data folder if someone put it there.
  const updCand = [
    path.join(APP_DIR, 'update.ps1'),
    path.join(APP_DIR, '..', 'deploy', 'update.ps1'),
    path.join(APP_DIR, '..', 'update.ps1'),
    root ? path.join(root, 'deploy', 'update.ps1') : '',
    root ? path.join(root, 'update.ps1') : '',
    path.join(DATA_DIR, 'update.ps1'),
  ].filter(Boolean);
  UPDATE_PS1 = updCand.find((f) => isFile(f)) || '';
  // managed = <root>\runtime\current layout (our installer), bare = unpacked
  // release zip whose bin\tela.exe sits at the root, source = checkout.
  ENV_LAYOUT = !exe ? 'none'
    : (isFile(path.join(CURRENT, 'bin', 'tela.exe')) ? 'managed'
      : (looksLikeSourceTree(root || '') ? 'source' : 'bare'));

  // models: explicit config wins, then a normal tela layout, then a binder
  // over a flat download folder, then ComfyUI's models directory.
  // explicit config, then an explicit env var, then a normal tela layout
  const candidates = probeModelDirs(root);
  const picked = (Array.isArray(CONFIG.models) ? CONFIG.models : []).filter((d) => isDir(d));
  const explicit = picked.length > 1
    ? (pickModelRoot(picked) || picked[0])
    : (picked[0] || CONFIG.models || process.env.TELA_MODELS || '');
  let models = explicit || (root && path.join(root, 'runtime', 'models')) || '';
  if (explicit && !looksLikeModelRoot(explicit)) {
    // Someone pointed us at a plain download folder: sort it into slots by name
    // instead of silently using a different directory.
    try { models = bindFlatModels(explicit, false).root; } catch (_) { models = explicit; }
  } else if (!models || !looksLikeModelRoot(models)) {
    const rootsWithModels = candidates.filter((c) => looksLikeModelRoot(c));
    if (rootsWithModels.length) {
      models = pickModelRoot(rootsWithModels) || rootsWithModels[0];
    } else if (candidates.length) {
      const flat = candidates.find((c) => !looksLikeModelRoot(c));
      if (flat) {
        try { models = bindFlatModels(flat, false).root; } catch (_) { models = flat; }
      }
    }
  }
  MODELS = models || path.join(DATA_DIR, 'modelroot');
  OUTPUTS = CONFIG.outputs || process.env.TELA_OUTPUT_DIR || (root ? path.join(RUNTIME, 'outputs') : path.join(DATA_DIR, 'outputs'));
  CACHE = process.env.TELA_CACHE || (root ? path.join(RUNTIME, 'cache') : path.join(DATA_DIR, 'cache'));
  INPUTS = CONFIG.inputs || path.join(DATA_DIR, 'inputs');
  LOGS = path.join(DATA_DIR, 'logs');

  for (const d of [OUTPUTS, INPUTS, LOGS]) fs.mkdirSync(d, { recursive: true });
  PROMPT_DIR = path.join(INPUTS, 'prompts');
  ALIAS_DIR = path.join(INPUTS, 'alias');
  fs.mkdirSync(PROMPT_DIR, { recursive: true });
  fs.mkdirSync(ALIAS_DIR, { recursive: true });

  ENV = {
    root: root || '',
    exe: TELA,
    version: '', gpu: '', hasUpdateScript: isFile(UPDATE_PS1),
    models: MODELS, outputs: OUTPUTS, inputs: INPUTS, logs: LOGS, cache: CACHE,
    runtime: RUNTIME,
    candidates: roots.map((r) => r.root),
    sourceTree: root ? looksLikeSourceTree(root) : false,
    modelRoots: candidates.filter((c) => looksLikeModelRoot(c)),
  };
  return ENV;
}
resolveEnv();

const NONASCII = /[^\x00-\x7F]/;

// Windows hands argv to native programs as ANSI bytes (this box is CP936), but
// tela decodes its arguments as UTF-8. Any non-ASCII argument therefore arrives
// as mojibake - a Chinese prompt turns into garbage tokens and the render is
// unrelated to what was asked. Prompts have an escape hatch (`--prompt @file`,
// read as UTF-8), so route anything non-ASCII through a file.
function promptArg(text, tag) {
  if (!text) return null;
  if (!NONASCII.test(text)) return text;
  const h = crypto.createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 12);
  const file = path.join(PROMPT_DIR, tag + '-' + h + '.txt');
  if (!fs.existsSync(file) || fs.statSync(file).size === 0) fs.writeFileSync(file, text, 'utf8');
  return '@' + file;
}

// Same limitation for paths: a reference image called "猫.png" cannot be passed
// on the command line. Give the engine an ASCII alias (hard link when possible).
function pathArg(p) {
  if (!p) return null;
  if (!NONASCII.test(p)) return p;
  const abs = path.resolve(ENV.root || APP_DIR, p);
  const ext = path.extname(abs);
  const h = crypto.createHash('sha1').update(abs, 'utf8').digest('hex').slice(0, 12);
  const alias = path.join(ALIAS_DIR, h + ext);
  if (!fs.existsSync(alias)) {
    try { fs.linkSync(abs, alias); }
    catch (_) { fs.copyFileSync(abs, alias); }
  }
  return alias;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.wav': 'audio/wav', '.mp3': 'audio/mpeg',
  '.json': 'application/json', '.txt': 'text/plain; charset=utf-8',
  '.safetensors': 'application/octet-stream',
};

// ---------------------------------------------------------------- child env
function childEnv() {
  return Object.assign({}, process.env, {
    TELA_MODELS: MODELS,
    COMFYUI_MODELS: 'off',
    TELA_CACHE: CACHE,
    TELA_OUTPUT_DIR: OUTPUTS,
  });
}

// ---------------------------------------------------------------- job model
let job = null; // single active job
const clients = new Set(); // SSE response objects

// ------------------------------------------------------------------ live perf
// One tick per second, pushed over SSE: enough for a Task-Manager style panel
// without touching the render process.
const PERF = {
  cpu: { pct: 0, cores: os.cpus().length, clock: 0 },
  mem: { used: 0, total: 0, pct: 0 },
  disk: { used: 0, total: 0, pct: 0 },
  gpu: { name: '', util: 0, memUsed: 0, memTotal: 0, temp: 0, power: 0, enc: 0, dec: 0, ok: false },
  at: 0,
};
const PERF_HIST = { cpu: [], mem: [], disk: [], gpu: [] };
const PERF_POINTS = 60;
let cpuPrev = os.cpus();
let gpuBusy = false;

function num(v) {
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

function sampleCpu() {
  const now = os.cpus();
  let idle = 0;
  let total = 0;
  for (let i = 0; i < now.length; i++) {
    const a = now[i].times;
    const b = (cpuPrev[i] && cpuPrev[i].times) || a;
    idle += a.idle - b.idle;
    total += (a.user - b.user) + (a.nice - b.nice) + (a.sys - b.sys) + (a.idle - b.idle) + (a.irq - b.irq);
  }
  cpuPrev = now;
  PERF.cpu.pct = total > 0 ? Math.max(0, Math.min(100, Math.round((1 - idle / total) * 100))) : 0;
  PERF.cpu.cores = now.length;
  PERF.cpu.clock = Math.round((now[0].speed || 0)) / 1000;
}

function sampleMem() {
  const total = os.totalmem();
  const used = total - os.freemem();
  PERF.mem = {
    used: Math.round((used / 2 ** 30) * 10) / 10,
    total: Math.round((total / 2 ** 30) * 10) / 10,
    pct: Math.round((used / total) * 100),
  };
}

function sampleDisk() {
  try {
    const st = fs.statfsSync(ENV.root || APP_DIR);
    const total = st.blocks * st.bsize;
    const free = st.bavail * st.bsize;
    PERF.disk = {
      used: Math.round(((total - free) / 2 ** 30) * 10) / 10,
      total: Math.round((total / 2 ** 30) * 10) / 10,
      pct: Math.round(((total - free) / total) * 100),
    };
  } catch (_) { /* keep the previous sample */ }
}

function sampleGpu() {
  if (gpuBusy) return;
  gpuBusy = true;
  const q = 'name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,utilization.encoder,utilization.decoder';
  let p;
  try {
    p = spawn('nvidia-smi', ['--query-gpu=' + q, '--format=csv,noheader,nounits'], { windowsHide: true });
  } catch (_) { gpuBusy = false; return; }
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.on('error', () => { gpuBusy = false; });
  p.on('close', () => {
    gpuBusy = false;
    const line = out.trim().split(/\r?\n/)[0];
    if (!line) return;
    const f = line.split(',').map((x) => x.trim());
    PERF.gpu = {
      name: f[0] || PERF.gpu.name,
      util: num(f[1]),
      memUsed: Math.round((num(f[2]) / 1024) * 10) / 10,
      memTotal: Math.round((num(f[3]) / 1024) * 10) / 10,
      temp: num(f[4]),
      power: num(f[5]),
      enc: num(f[6]),
      dec: num(f[7]),
      ok: true,
    };
  });
}

function perfSnapshot() {
  return { cpu: PERF.cpu, mem: PERF.mem, disk: PERF.disk, gpu: PERF.gpu, at: PERF.at, hist: PERF_HIST };
}

function samplePerf() {
  sampleCpu();
  sampleMem();
  sampleDisk();
  sampleGpu();
  PERF.at = Date.now();
  PERF_HIST.cpu.push(PERF.cpu.pct);
  PERF_HIST.mem.push(PERF.mem.pct);
  PERF_HIST.disk.push(PERF.disk.pct);
  PERF_HIST.gpu.push(PERF.gpu.ok ? PERF.gpu.util : 0);
  for (const k of Object.keys(PERF_HIST)) {
    if (PERF_HIST[k].length > PERF_POINTS) PERF_HIST[k].splice(0, PERF_HIST[k].length - PERF_POINTS);
  }
  broadcast({ t: 'perf', perf: perfSnapshot() });
}

function snapJob() {
  if (!job) return null;
  if (job.kind === 'render' && job.meta) computeProgress(job);
  return {
    id: job.id, kind: job.kind, label: job.label, status: job.status,
    startedAt: job.startedAt, endedAt: job.endedAt, exitCode: job.exitCode,
    args: job.args, meta: job.meta, lines: job.log.length,
  };
}

function send(res, obj) {
  try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch (_) { /* gone */ }
}
function broadcast(obj) { for (const c of clients) send(c, obj); }

function clean(text) {
  // tela ends lines with CRLF and redraws its HUD with bare CR; keep the last
  // non-empty CR segment (the newest state of that line) and drop ANSI escapes.
  const parts = String(text).split('\r').filter((x) => x.length);
  const last = parts.length ? parts[parts.length - 1] : '';
  return last.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
}

const STAGE_RULES = [
  [/ready in/i, '初始化'],
  [/^model /i, '加载权重'],
  [/w4a4 self-contained|w4a8 self-contained|pdd loaded/i, '加载 DiT'],
  [/text_w4a8|text_w8a8|text_encoder prefix/i, '文本编码'],
  [/^cache prompt=/i, '缓存'],
  [/after encode|codecs evicted/i, '释放编码器'],
  [/vae loaded/i, 'VAE'],
  [/refmod|ref_cache|pcrg/i, '参考模块'],
  [/^schedule source|^schedule /i, '采样'],
  [/^stages /i, '计时'],
  [/\[tela:perf\]/i, '性能统计'],
  [/^clip /i, '收尾'],
  [/^render /i, '完成'],
];

// Percent bands per stage. "采样" is the long one and is interpolated by time.
const PHASE_BANDS = {
  '启动': [0, 2], '初始化': [2, 5], '加载权重': [5, 10], '加载 DiT': [10, 16],
  '文本编码': [16, 24], '缓存': [24, 26], '释放编码器': [26, 27], 'VAE': [27, 30],
  '参考模块': [30, 32], '采样': [32, 92], '计时': [92, 94], '性能统计': [94, 97],
  '收尾': [97, 99.5], '解码': [92, 96], '封装': [96, 99], '完成': [100, 100],
};

const STATS_PATH = STATS_FILE;
let STATS = (() => {
  try { return readJson(STATS_PATH); } catch (_) { return {}; }
})();
function saveStats() {
  try { fs.writeFileSync(STATS_PATH, JSON.stringify(STATS, null, 1)); } catch (_) { /* ignore */ }
}

function argOf(args, name) {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : null;
}

function computeProgress(job) {
  const m = job.meta;
  const elapsed = (job.endedAt || Date.now()) - job.startedAt;
  const est = Math.max(2000, m.estimateMs || 15000);
  const steps = m.steps || 8;
  const per = m.msPerStep || 450;

  // Sampling starts right after the text encoder is evicted / the VAE loads;
  // tela prints no per-step line, so the step counter is interpolated from the
  // learned ms-per-step and always moves forward.
  // tela logs nothing between the encoder eviction and the final timing line,
  // so the VAE/eviction phase is really "sampling" once the clock started.
  if (job.status === 'running' && m.sampleStart &&
      ['采样', 'VAE', '释放编码器', '缓存'].indexOf(m.rawStage) >= 0) {
    m.stage = '采样';
  }

  if (job.status !== 'running') {
    m.stepText = '';
  } else if (m.stage === '采样' && m.sampleStart) {
    const f = Math.max(0, Math.min(0.999, (Date.now() - m.sampleStart) / Math.max(150, per * steps)));
    const done = Math.max(1, Math.min(steps, Math.floor(f * steps) + 1));
    m.stepText = '采样 ' + done + '/' + steps + ' 步';
    m.sampleFrac = f;
  } else if (m.stage === '文本编码') {
    m.stepText = '编码提示词';
  } else if (m.stage === '加载权重' || m.stage === '加载 DiT' || m.stage === '初始化') {
    m.stepText = '载入模型';
  } else {
    m.stepText = '';
  }

  // Time-based curve, floored by the phase the log has proven, so the bar keeps
  // moving even when tela is silent for many seconds during sampling.
  const band = PHASE_BANDS[m.stage] || [0, 0];
  let pct = Math.max((elapsed / est) * 100, band[0]);
  if (job.status === 'done') pct = 100;
  else if (job.status === 'failed') pct = Math.min(Math.max(pct, band[0]), 99);
  else pct = Math.min(pct, 99);
  m.percent = Math.max(0, Math.min(100, pct));
  m.etaMs = job.status === 'running' ? Math.max(0, est - elapsed) : 0;
}


function noteProgress(line) {
  const m = job.meta;
  const prevStage = m.stage;
  for (const [re, label] of STAGE_RULES) {
    if (re.test(line)) { m.stage = label; break; }
  }
  m.rawStage = m.stage;
  if (!m.sampleStart && (m.stage === '采样' || m.stage === '释放编码器' || m.stage === 'VAE')) {
    m.sampleStart = Date.now();
    // Nothing is logged between here and the final "stages ..." line, so from
    // the engine's point of view we are sampling now.
    m.stage = '采样';
  }
  // sampling progress: "step 12/25", "i=2/5", "window 1/3"
  let p = line.match(/\bstep\s+(\d+)\s*\/\s*(\d+)/i);
  if (!p) p = line.match(/\bi\s*=\s*(\d+)\s*\/\s*(\d+)/);
  if (!p) p = line.match(/\bwindow\s+(\d+)\s*\/\s*(\d+)/i);
  if (p) {
    const done = parseInt(p[1], 10), total = parseInt(p[2], 10);
    if (total > 0) {
      m.unit = { done, total };
      m.percent = Math.max(0, Math.min(100, Math.round((done / total) * 100)));
    }
  }
  const q = line.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
  if (q) {
    const v = parseFloat(q[1]);
    if (v >= 0 && v <= 100) { m.percent = Math.round(v); m.unit = null; }
  }
  const mm = line.match(/^model (\w+)=(.+?)\s+\[(\w+)\]$/);
  if (mm) { (m.models = m.models || {})[mm[1]] = { file: path.basename(mm[2]), via: mm[3] }; }
  const rl = line.match(/^render\s+(.+)$/);
  if (rl) m.summary = rl[1].trim();
  const st = line.match(/^stages\s+(.+)$/);
  if (st) {
    m.stages = {};
    for (const kv of st[1].split(/\s+/)) {
      const kvm = kv.match(/^([a-z_]+)=(-?[\d.]+)$/);
      if (kvm) m.stages[kvm[1]] = parseFloat(kvm[2]);
    }
  }
  if (/^tela: /i.test(line)) m.error = line.replace(/^tela:\s*/i, '');
}

function onLine(line) {
  const text = clean(line);
  if (!text.trim()) return;
  job.log.push(text);
  if (job.log.length > 6000) job.log.splice(0, job.log.length - 6000);
  try { fs.appendFileSync(job.logPath, text + '\n'); } catch (_) { /* ignore */ }
  if (job.kind === 'render') noteProgress(text);
  broadcast({ t: 'log', id: job.id, line: text });
}

// deploy\update.ps1 prints "available   v0.5.19  (cu134)" when a newer engine is
// published; scrape it back out so the UI can name the version it found.
function updLatestFromLog(log) {
  for (const raw of (log || []).slice().reverse()) {
    const m = /available\s+v?(\d+(?:\.\d+)+)/i.exec(String(raw).replace(/\u001b\[[0-9;]*m/g, ''));
    if (m) return m[1];
  }
  return '';
}
function startJob(kind, label, exe, args, meta) {
  if (job && job.status === 'running') throw new Error('already running');
  const id = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + Math.random().toString(36).slice(2, 6);
  const logPath = path.join(LOGS, kind + '-' + id + '.log');
  fs.writeFileSync(logPath, '');
  job = {
    id, kind, label, args, logPath, log: [],
    child: null, startedAt: Date.now(), endedAt: null, status: 'running', exitCode: null,
    meta: Object.assign({ stage: '启动', percent: 0, models: {}, stages: null, summary: null, error: null, output: null }, meta || {}),
  };
  let child;
  try {
    child = spawn(exe, args, { cwd: ENV.root || APP_DIR, env: childEnv(), windowsHide: true });
  } catch (e) {
    job.status = 'failed'; job.meta.error = String(e && e.message || e); job.endedAt = Date.now();
    broadcast({ t: 'state', job: snapJob() });
    throw e;
  }
  job.child = child;
  job.tempName = (meta && meta.tempName) || null;
  job.outName = (meta && meta.outputName) || null;
  // sampling-rate bookkeeping: every render teaches the estimator how fast this
  // shape samples, so the progress bar can interpolate instead of sitting still.
  const steps = Number(argOf(args, 'steps') || 8);
  const frames = Number(argOf(args, 'frames') || 1);
  const sizeKey = (argOf(args, 'size') || (argOf(args, 'width') || '0') + 'x' + (argOf(args, 'height') || '0'));
  job.meta.steps = steps;
  job.meta.frames = frames;
  job.meta.sizeKey = sizeKey;
  // Per-step cost scales with pixels x frames (measured here: 0.26 MP x 56 f ->
  // ~1.16 s/step, 0.92 MP x 73 f -> ~6.6 s/step), so the prior is a global
  // ms-per-pixel-frame rate that every finished render refines.
  const px = (() => {
    const hit = /^(\d+)x(\d+)$/.exec(sizeKey || '');
    if (hit) return Number(hit[1]) * Number(hit[2]);
    return (parseFloat(sizeKey || '0.92') || 0.92) * 1e6;
  })();
  job.meta.px = px;
  job.statsKey = 'rate|' + sizeKey + '|' + frames;
  job.meta.msPerStep = Math.max(200, Math.min(20000,
    Math.round((STATS.pxrate || 8.5e-5) * px * Math.max(1, frames))));
  job.meta.estimateMs = 5000 + 2500 + steps * job.meta.msPerStep + (frames > 1 ? frames * 70 : 400);
  const ticker = setInterval(() => {
    if (!job || job.status !== 'running') { clearInterval(ticker); return; }
    broadcast({ t: 'state', job: snapJob() });
  }, 500);
  console.error('[job] ' + kind + ' ' + label + ' (pid ' + child.pid + ')');
  let buf = '';
  const feed = (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      onLine(line);
    }
    if (buf.length > 4000) { onLine(buf); buf = ''; }
  };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', feed);
  child.stderr.on('data', feed);
  child.on('error', (e) => { onLine('tela: ' + (e && e.message || e)); });
  child.on('close', (code) => {
   try {
    if (buf.trim()) onLine(buf);
    buf = '';
    clearInterval(ticker);
    job.exitCode = code;
    job.status = code === 0 ? 'done' : 'failed';
    // deploy\update.ps1 -Check follows the diff(1) convention: 0 = up to date,
    // 2 = update available, 1 = error. Treating 2 as a failure hid the very
    // answer the user asked for, so map it onto "done + available".
    if (job.kind === 'update' && job.meta && job.meta.action === 'check' && code === 2) {
      job.status = 'done';
      job.meta.updateAvailable = true;
      const latest = (job.meta.latest = updLatestFromLog(job.log));
      if (latest) job.meta.version = latest;
    } else if (job.kind === 'update' && job.meta && job.meta.action === 'check' && code === 0) {
      job.meta.updateAvailable = false;
    }
    job.endedAt = Date.now();
    if (job.kind === 'render' && code === 0 && job.meta.stages && job.meta.stages.sample_ms && steps > 0) {
      const per = job.meta.stages.sample_ms / steps;
      const prev = STATS[job.statsKey];
      STATS[job.statsKey] = prev ? Math.round(prev * 0.5 + per * 0.5) : Math.round(per);
      saveStats();
    }
    if (job.kind === 'render') {
      job.meta.percent = code === 0 ? 100 : job.meta.percent;
      job.meta.stage = code === 0 ? '完成' : '失败';
      if (code === 0 && job.tempName && job.tempName !== job.outName) {
        try {
          const from = path.join(OUTPUTS, job.tempName);
          let to = path.join(OUTPUTS, job.outName);
          let n = 1;
          while (fs.existsSync(to)) {
            const ext = path.extname(job.outName);
            to = path.join(OUTPUTS, path.basename(job.outName, ext) + '_' + String(n++).padStart(5, '0') + ext);
          }
          if (fs.existsSync(from)) fs.renameSync(from, to);
        } catch (_) { /* keep the ascii name */ }
      }
      job.meta.output = findNewestOutput(job.startedAt);
      const newest = job.meta.output;
      const outPath = newest ? path.join(OUTPUTS, newest.name) : '';
      if (outPath && fs.existsSync(outPath)) {
        // The tail of a render is where Windows bites: ffmpeg rewrites the mp4,
        // the preview starts streaming it, Defender scans it. Every one of those
        // can turn a stat/rename into EPERM, so the whole post-step is fenced --
        // a failure here may cost the size readout, never the process.
        normalizeAudio(outPath, (line) => broadcast({ t: 'log', which: 'log', line }))
          .catch(() => null)
          .then(() => {
            try {
              const after = findNewestOutput(job.startedAt);
              if (after) job.meta.output = after;
            } catch (e) { noteError('finish/scan', e); }
            try { broadcast({ t: 'state', job: snapJob() }); } catch (e) { noteError('finish/broadcast', e); }
          })
          .catch((e) => noteError('finish/then', e));
      }
    } else {
      job.meta.stage = code === 0 ? '完成' : '失败';
    }
    broadcast({ t: 'done', job: snapJob() });
   } catch (e) {
    // Whatever went wrong while closing out a job, the UI must still hear about
    // it: a half-reported job is better than a vanished window.
    noteError('job/close', e);
    try { job.status = job.status === 'running' ? 'failed' : job.status; job.meta.error = String(e && e.message || e); } catch (_) {}
    try { broadcast({ t: 'done', job: snapJob() }); } catch (_) {}
   }
  });
  broadcast({ t: 'state', job: snapJob() });
  return job;
}

// ---------------------------------------------------------- audio post-process
// The engine hands back whatever the audio VAE decoded: one clip comes out at
// -7 LUFS and clips, the next is near-silence at -40 LUFS. There is no audio
// normalisation flag, so level-match here unless the user turned it off.

// ---------------------------------------------------------------- posters
// A grid of <video> elements chokes the compositor; a cached JPEG frame per clip
// keeps the gallery instant and only loads the real file when it is opened.
const POSTER_DIR = path.join(DATA_DIR, 'posters');
const posterBusy = new Map();
let posterChain = Promise.resolve();

function posterKey(full) {
  try {
    const st = fs.statSync(full);
    return crypto.createHash('sha1').update(full + '|' + st.size + '|' + Math.round(st.mtimeMs)).digest('hex').slice(0, 20) + '.jpg';
  } catch (_) { return null; }
}

function posterSpawn(full, dest) {
  return new Promise((resolve) => {
    try { fs.mkdirSync(POSTER_DIR, { recursive: true }); } catch (_) {}
    const tmp = dest + '.' + process.pid + '.tmp.jpg';
    const p = spawn('ffmpeg', ['-hide_banner', '-nostats', '-y', '-ss', '0.35', '-i', full,
      '-frames:v', '1', '-vf', 'scale=560:-2', '-q:v', '4', tmp], { windowsHide: true });
    const timer = setTimeout(() => { try { p.kill(); } catch (_) {} }, 25000);
    const settle = () => {
      clearTimeout(timer);
      let ok = false;
      try {
        if (fs.existsSync(tmp) && fs.statSync(tmp).size > 512) { fs.renameSync(tmp, dest); ok = true; }
      } catch (_) {}
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
      resolve(ok ? dest : null);
    };
    p.on('error', settle);
    p.on('close', settle);
  });
}


// Grids render hundreds of tiles; a scaled JPEG per file keeps scrolling smooth
// even when the outputs folder grows. Same serialised-spawn trick as posters.
const THUMB_DIR = path.join(DATA_DIR, 'thumbs');
const thumbBusy = new Map();
let thumbChain = Promise.resolve();

function thumbKey(full, w) {
  const st = fs.statSync(full);
  return crypto.createHash('sha1').update(full + '|' + st.size + '|' + Math.round(st.mtimeMs) + '|' + w).digest('hex').slice(0, 20) + '.jpg';
}

function thumbSpawn(full, dest, w) {
  return new Promise((resolve) => {
    try { fs.mkdirSync(THUMB_DIR, { recursive: true }); } catch (_) {}
    const tmp = dest + '.' + process.pid + '.tmp.jpg';
    const isVid = /\.(mp4|webm|mov|mkv|avi)$/i.test(full);
    const args = ['-hide_banner', '-nostats', '-y'];
    if (isVid) args.push('-ss', '0.35');
    args.push('-i', full, '-frames:v', '1', '-vf', 'scale=' + w + ':-2', '-q:v', '5', tmp);
    const proc = spawn('ffmpeg', args, { windowsHide: true });
    const timer = setTimeout(() => { try { proc.kill(); } catch (_) {} }, 20000);
    const settle = () => {
      clearTimeout(timer);
      let ok = false;
      try {
        if (fs.existsSync(tmp) && fs.statSync(tmp).size > 256) { fs.renameSync(tmp, dest); ok = true; }
      } catch (_) {}
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
      resolve(ok ? dest : null);
    };
    proc.on('error', settle);
    proc.on('close', settle);
  });
}

function thumbFor(full, w) {
  let key;
  try { key = thumbKey(full, w); } catch (_) { return Promise.resolve(null); }
  const dest = path.join(THUMB_DIR, key);
  if (fs.existsSync(dest)) return Promise.resolve(dest);
  if (thumbBusy.has(key)) return thumbBusy.get(key);
  const job = thumbChain.then(() => thumbSpawn(full, dest, w), () => thumbSpawn(full, dest, w))
    .then((out) => { thumbBusy.delete(key); return out; });
  thumbChain = job.then(() => undefined, () => undefined);
  thumbBusy.set(key, job);
  return job;
}

function posterFor(full) {
  const key = posterKey(full);
  if (!key) return Promise.resolve(null);
  const dest = path.join(POSTER_DIR, key);
  if (fs.existsSync(dest)) return Promise.resolve(dest);
  if (posterBusy.has(key)) return posterBusy.get(key);
  // Serialise ffmpeg: 32 concurrent spawns starve the disk and some frames time out.
  const job = posterChain.then(() => posterSpawn(full, dest), () => posterSpawn(full, dest))
    .then((out) => { posterBusy.delete(key); return out; });
  posterChain = job.then(() => undefined, () => undefined);
  posterBusy.set(key, job);
  return job;
}
function runFfmpeg(args) {
  return new Promise((resolve) => {
    const p = spawn('ffmpeg', args, { windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', () => resolve({ code: -1, out, err }));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

async function normalizeAudio(file, log) {
  if (CONFIG.audioNorm === false) return null;
  if (!/\.mp4$/i.test(file)) return null;
  const probe = await runFfmpeg(['-hide_banner', '-nostats', '-i', file,
    '-map', '0:a:0', '-c', 'copy', '-f', 'null', '-']);
  if (probe.code !== 0) return null; // no audio stream
  const meas = await runFfmpeg(['-hide_banner', '-nostats', '-i', file,
    '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-']);
  const m = /"input_i"\s*:\s*"?(-?\d+(?:\.\d+)?)"?/.exec(meas.err);
  const tp = /"input_tp"\s*:\s*"?(-?\d+(?:\.\d+)?)"?/.exec(meas.err);
  if (!m) return null;
  const lufs = Number(m[1]);
  if (log) log('[audio] 输入响度 ' + lufs.toFixed(1) + ' LUFS · 峰值 ' + (tp ? Number(tp[1]).toFixed(1) : '?') + ' dBTP');
  if (lufs < -30) {
    if (log) log('[audio] 音轨几乎是静音，跳过标准化（提示词里可以写上声音/对白描述）');
    return { skipped: 'silent', lufs };
  }
  if (lufs > -17 && lufs < -15 && (!tp || Number(tp[1]) < -2)) return { skipped: 'ok', lufs };
  const tmp = file.replace(/\.mp4$/i, '.norm.mp4');
  const r = await runFfmpeg(['-hide_banner', '-nostats', '-y', '-i', file,
    '-c:v', 'copy', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '32000', tmp]);
  if (r.code !== 0 || !fs.existsSync(tmp)) { try { fs.unlinkSync(tmp); } catch (_) {} return { error: 'ffmpeg failed' }; }
  // Windows: the engine or the freshly opened <video> may still hold the file
  // for a few hundred ms. Retry instead of giving up on the first EPERM.
  let replaced = false;
  for (let attempt = 0; attempt < 4 && !replaced; attempt++) {
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
      fs.renameSync(tmp, file);
      replaced = true;
    } catch (e) {
      if (attempt === 3) { noteError('normalize/replace', e); return { error: 'replace failed' }; }
      await new Promise((r2) => setTimeout(r2, 150));
    }
  }
  if (!replaced) return { error: 'replace failed' };
  if (log) log('[audio] 已标准化到 -16 LUFS（峰值不超 -1.5 dBTP）');
  return { normalized: true, from: lufs };
}
function stopJob() {
  if (!job || job.status !== 'running') return false;
  const child = job.child;
  try {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
  } catch (_) { /* ignore */ }
  job.status = 'cancelled';
  job.meta.stage = '已停止';
  job.endedAt = Date.now();
  broadcast({ t: 'done', job: snapJob() });
  return true;
}

function findNewestOutput(since) {
  const sinceMs = since - 2000;
  let best = null;
  let entries;
  try { entries = fs.readdirSync(OUTPUTS, { withFileTypes: true }); } catch (_) { return null; }
  for (const e of entries) {
    if (!e.isFile()) continue;
    const full = path.join(OUTPUTS, e.name);
    // Windows hands out EPERM/EACCES/EBUSY for a file that ffmpeg, the <video>
    // element or Defender still holds (or one that is mid "delete pending").
    // A single locked file must never take the whole app down.
    let st;
    try { st = fs.statSync(full); } catch (_) { continue; }
    if (st.mtimeMs < sinceMs) continue;
    if (!best || st.mtimeMs > best.mtimeMs) best = { name: e.name, size: st.size, mtimeMs: st.mtimeMs };
  }
  return best;
}

// ---------------------------------------------------------------- helpers
function readText(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (_) { return null; }
}

let EXE_VERSION = null;
// A bare release folder has no runtime/current, so ask the binary itself.
function exeVersion() {
  if (EXE_VERSION !== null) return EXE_VERSION;
  EXE_VERSION = '?';
  if (!TELA) return EXE_VERSION;
  try {
    const out = execFileSync(TELA, ['--version'], { timeout: 8000, windowsHide: true, encoding: 'utf8' });
    const m = String(out).match(/(\d+\.\d+\.\d+)/);
    if (m) EXE_VERSION = m[1];
  } catch (_) { /* leave '?' */ }
  return EXE_VERSION;
}

function currentVersion() {
  const vt = readText(path.join(CURRENT, 'VERSION.txt'));
  if (vt) {
    const m = vt.match(/^version=(.+)$/m);
    if (m) return m[1].trim();
  }
  try {
    const link = fs.readlinkSync(CURRENT);
    return path.basename(link).replace(/^v/, '');
  } catch (_) { return exeVersion(); }
}

function listVersions() {
  const out = [];
  if (!isDir(VERSIONS) && TELA) {
    const v = exeVersion();
    return [{ name: v === '?' ? 'current' : 'v' + v, path: path.dirname(path.dirname(TELA)), current: true, cuda: null, installed: null }];
  }
  try {
    for (const e of fs.readdirSync(VERSIONS, { withFileTypes: true })) {
      if (!e.isDirectory() || !/^v/.test(e.name) || /\.staging$/.test(e.name)) continue;
      let vt = null;
      const raw = readText(path.join(VERSIONS, e.name, 'VERSION.txt'));
      if (raw) {
        const cuda = (raw.match(/^cuda=(.+)$/m) || [])[1];
        const installed = (raw.match(/^installed=(.+)$/m) || [])[1];
        vt = { cuda: cuda ? cuda.trim() : null, installed: installed ? installed.trim() : null };
      }
      out.push({ name: e.name, dir: path.join(VERSIONS, e.name), meta: vt });
    }
  } catch (_) { /* none */ }
  out.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
  const cur = currentVersion();
  return out.map((v) => ({ name: v.name, meta: v.meta, current: v.name.replace(/^v/, '') === cur }));
}

// tela's loader wants the ComfyUI-style state dict remapped under
// `model.diffusion_model.`; weights exported for ComfyUI itself carry bare
// names (video_patch_proj.weight) and fail at load time with a missing tensor.
// The safetensors header is plain JSON, so a few KB is enough to tell them apart.
function checkpointFormat(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const len = Buffer.alloc(8);
    fs.readSync(fd, len, 0, 8, 0);
    const size = Number(len.readBigUInt64LE(0));
    if (!size || size > 64 * 1024 * 1024) return 'unknown';
    const buf = Buffer.alloc(Math.min(size, 512 * 1024));
    fs.readSync(fd, buf, 0, buf.length, 8);
    const head = JSON.parse(buf.toString('utf8').replace(/\u0000+$/, '') + '');
    const keys = Object.keys(head);
    if (keys.some((k) => k.startsWith('model.diffusion_model.'))) return 'tela';
    if (keys.some((k) => k === 'video_patch_proj.weight' || k.startsWith('blocks.'))) return 'comfyui';
    return 'unknown';
  } catch (_) {
    return 'unknown';
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
  }
}

function listDir(dir, extRe, base) {
  const out = [];
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      // A merged model root links each weight in with a junction, so entries
      // arrive as links: follow them before deciding what they are.
      let st = null;
      try { st = fs.statSync(full); } catch (_) { continue; }
      if (!st.isFile() || !extRe.test(e.name)) continue;
      out.push({ name: e.name, rel: base + '/' + e.name, size: st.size, mtimeMs: st.mtimeMs, fmt: checkpointFormat(full) });
    }
  } catch (_) { /* missing dir */ }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function modelsSnapshot() {
  const r = {};
  r.diffusion_models = listDir(path.join(MODELS, 'diffusion_models'), /\.safetensors$/i, 'diffusion_models');
  r.vae = listDir(path.join(MODELS, 'vae'), /\.safetensors$/i, 'vae');
  r.text_encoders = listDir(path.join(MODELS, 'text_encoders'), /\.safetensors$/i, 'text_encoders');
  r.loras = listDir(path.join(MODELS, 'loras'), /\.safetensors$/i, 'loras');
  r.refmods = listDir(path.join(MODELS, 'refmods'), /\.safetensors$/i, 'refmods');
  try {
    r.presets = fs.readdirSync(path.join(CURRENT, 'presets')).filter((f) => f.endsWith('.txt'));
  } catch (_) { r.presets = []; }
  const te = r.text_encoders.find((x) => /^qwen3vl_32b_minimax_h3_int4\.safetensors$/i.test(x.name));
  r.encoder = {
    int4: !!te,
    nvfp4: r.text_encoders.some((x) => /nvfp4/i.test(x.name)),
    note: te ? 'INT4 (W4A8) 文本编码器就位' : '缺少 INT4 文本编码器，将回退到 NVFP4/INT8',
  };
  return r;
}

// Every preset pins an exact file set. A friend who only grabbed the Ref2VA
// family should be told what is missing *and* where to fetch it instead of
// watching a render fail on an unreadable weight.
const MODEL_REQ = [
  ['minimax-h3-ref2va-int4.safetensors', 'diffusion_models', 11773628456, 'https://huggingface.co/sfumato-ai/MiniMax-H3-INT4/resolve/main/dit/minimax-h3-ref2va-int4.safetensors', '参考图 / 参考视频底座', ['pika-6', 'lx2v-8']],
  ['minimax-h3-fl2va-int4.safetensors', 'diffusion_models', 11776375210, 'https://huggingface.co/sfumato-ai/MiniMax-H3-INT4/resolve/main/dit/minimax-h3-fl2va-int4.safetensors', '文生 / 图生 / 首尾帧底座', ['lx2v-8']],
  ['minimax-h3-image-int4.safetensors', 'diffusion_models', 11785306586, 'https://huggingface.co/sfumato-ai/MiniMax-H3-INT4/resolve/main/dit/minimax-h3-image-int4.safetensors', '静帧 / 参考转图底座', ['still-20']],
  ['minimax_h3_fl2va_pruned_int8_convrot.safetensors', 'diffusion_models', 20974071776, 'https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors', 'pi-H3 专用 INT8 底座', ['pih3-4']],
  ['pi_h3_1_5_4step_dwd_adapter_int8_convrot.safetensors', 'loras', 2188760000, 'https://huggingface.co/Lakonik/pi-H3/resolve/main/pi_h3_1_5_4step_dwd_adapter_int8_convrot.safetensors', 'pi-H3 4 步 DWD 适配器', ['pih3-4']],
  ['pika_h3_flex_ref2va_comfy_bf16.safetensors', 'loras', 1955000000, 'https://huggingface.co/Pika-Labs/Pika-H3-Flex/resolve/main/comfy/loras/pika_h3_flex_ref2va_comfy_bf16.safetensors', 'Pika 6 步加速 LoRA（参考）', ['pika-6']],
  ['pika_h3_flex_fl2va_comfy_bf16.safetensors', 'loras', 1955000000, 'https://huggingface.co/Pika-Labs/Pika-H3-Flex/resolve/main/comfy/loras/pika_h3_flex_fl2va_comfy_bf16.safetensors', 'Pika 加速 LoRA（文生视频，可选）', []],
  ['minimax_h3_ref2v_turbo_8step_v1.1_768p_comfyui_bf16.safetensors', 'loras', 1955000000, 'https://huggingface.co/lightx2v/Minimax-h3-Turbo/resolve/main/minimax_h3_ref2v_turbo_8step_v1.1_768p_comfyui_bf16.safetensors', 'LightX2V 8 步加速 LoRA（参考）', ['lx2v-8']],
  ['minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors', 'loras', 1955000000, 'https://huggingface.co/lightx2v/Minimax-h3-Turbo/resolve/main/minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors', 'LightX2V 8 步加速 LoRA（文生）', ['lx2v-8']],
  ['qwen3vl_32b_minimax_h3_int4.safetensors', 'text_encoders', 14725124160, 'https://huggingface.co/sfumato-ai/MiniMax-H3-INT4/resolve/main/text_encoders/qwen3vl_32b_minimax_h3_int4.safetensors', '文本编码器（每台机器都要）', ['pika-6', 'lx2v-8', 'pih3-4', 'still-20']],
  ['minimax_h3_video_vae_int8_convrot.safetensors', 'vae', 2811065184, 'https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/vae/minimax_h3_video_vae_int8_convrot.safetensors', '视频 VAE', ['pika-6', 'lx2v-8', 'pih3-4']],
  ['minimax_h3_audio_vae_fp32.safetensors', 'vae', 605254808, 'https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/vae/minimax_h3_audio_vae_fp32.safetensors', '音频 VAE（要声音就得有）', ['pika-6', 'lx2v-8', 'pih3-4']],
  ['ostris_h3_image_vae_fp16.safetensors', 'vae', 1168505512, 'https://huggingface.co/ostris/ostris_h3_image_vae/resolve/main/ostris_h3_image_vae_fp16.safetensors', '静帧 VAE', ['still-20']],
];

function reqSnapshot() {
  const have = {};
  const has = (slot, name) => {
    const key = slot + '/' + name;
    if (key in have) return have[key];
    let ok = false;
    try { ok = fs.existsSync(path.join(MODELS, slot, name)); } catch (_) { ok = false; }
    have[key] = ok;
    return ok;
  };
  const items = MODEL_REQ.map(([name, slot, size, url, note, presets]) => ({
    name, slot, size, url, note, presets,
    dest: path.join(MODELS, slot),
    ok: has(slot, name),
  }));
  const missing = items.filter((x) => !x.ok);
  const broken = [];
  for (const p of ['pih3-4', 'pika-6', 'lx2v-8', 'still-20']) {
    const need = items.filter((x) => x.presets.indexOf(p) >= 0);
    if (need.some((x) => !x.ok)) broken.push(p);
  }
  return { modelsDir: MODELS, items, missing, broken };
}

function envSnapshot() {
  return {
    root: ENV.root || '',
    exe: TELA || '',
    found: !!TELA,
    models: MODELS,
    outputs: OUTPUTS,
    configFile: CONFIG_FILE,
    hasUpdateScript: !!UPDATE_PS1,
    engineLayout: ENV_LAYOUT,
    candidates: (ENV.candidates || []),
    sourceTree: !!ENV.sourceTree,
    modelRoots: (ENV.modelRoots || []),
  };
}

// Which generation modes this machine can actually run. The checkpoints carry
// their task in the name (ref2va / fl2va / image) and a friend may only have
// downloaded the Ref2VA family, so the UI greys out what is missing instead of
// failing at render time.
function modesSnapshot() {
  const m = modelsSnapshot();
  const pick = (re) => (m.diffusion_models || []).filter((f) => re.test(f.name)).map((f) => f.name);
  const ref = pick(/ref2va|r2v/i);
  const fl2v = pick(/fl2va|fl2v/i);
  const image = pick(/image/i);
  const hasVae = (m.vae || []).length > 0;
  const hasText = (m.text_encoders || []).length > 0;
  const common = !hasVae ? '缺少 VAE 权重' : !hasText ? '缺少文本编码器' : '';
  const mk = (id, label, list, extra) => ({
    id, label,
    ckpt: (list && list[0]) || '',
    ready: !common && !!(list && list.length),
    reason: common || (list && list.length ? '' : '缺少对应 DiT 权重'),
    ...extra,
  });
  return [
    mk('t2v', '文生视频', fl2v),
    mk('i2v', '图生视频', fl2v),
    mk('flf2v', '首尾帧', fl2v),
    mk('ref2va', '参考图生视频', ref),
    mk('refv2v', '参考视频生视频', ref),
    mk('still', '生成图像', image),
    mk('r2i', '参考转图', image),
  ];
}

// ------------------------------------------------------------- self update
// Notepad and PowerShell love to write UTF-8 BOMs; JSON.parse does not.
function readJson(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

function readSelf() {
  try { return readJson(SELF_FILE) || {}; } catch (_) { return {}; }
}

function selfUpdateState() {
  const me = readSelf();
  return {
    version: me.version || '0.0.0',
    repo: CONFIG.updateRepo || me.repo || '',
    branch: CONFIG.updateBranch || me.branch || 'main',
    source: CONFIG.updateSource || me.source || '',
    configured: !!(CONFIG.updateRepo || CONFIG.updateSource || me.repo || me.source),
    latest: me.latest || '',
    updateAvailable: !!me.updateAvailable,
    checkedAt: me.checkedAt || '',
    canRestart: true,
    contact: CONFIG.updateContact || me.contact || '',
  };
}

function updateBase(me) {
  if (me.source) return me.source;                       // local folder (testing)
  if (me.repo) return 'https://raw.githubusercontent.com/' + me.repo + '/' + me.branch + '/app/';
  return '';
}

// GitHub's raw CDN caches a path for a few minutes and ignores query strings, so a
// fresh push can still be served stale. Always try every mirror and accept only the
// bytes whose SHA-256 matches the manifest: stale mirrors then simply lose the race.
let HEAD_CACHE = { repo: '', branch: '', sha: '', at: 0 };

async function resolveHead(me) {
  if (me.source || !me.repo) return '';
  const branch = me.branch || 'main';
  const fresh = Date.now() - HEAD_CACHE.at < 60000;
  if (fresh && HEAD_CACHE.repo === me.repo && HEAD_CACHE.branch === branch) return HEAD_CACHE.sha;
  let sha = '';
  // github.com/commits/<branch>.atom is dynamic (no CDN, no auth), so it is the
  // most reliable way to learn the current head without hitting the API limit.
  try {
    const t = await fetchText('https://github.com/' + me.repo + '/commits/' + branch + '.atom');
    const m = /Grit::Commit\/([0-9a-f]{40})/.exec(t || '');
    if (m) sha = m[1];
  } catch (_) { /* fall through */ }
  if (!sha) {
    try {
      const r = await fetch('https://api.github.com/repos/' + me.repo + '/commits/' + branch, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'tela-ui' }, cache: 'no-store',
      });
      if (r.ok) { const j = await r.json(); sha = String((j && j.sha) || ''); }
    } catch (_) { /* offline: fall back to branch URLs */ }
  }
  HEAD_CACHE = { repo: me.repo, branch, sha, at: Date.now() };
  return sha;
}

function updateUrls(me, name, sha, prefix) {
  const dir = prefix || 'app';
  if (me.source) return [path.join(me.source, dir, name)];
  const ref = sha || me.branch;
  const raw = 'https://raw.githubusercontent.com/' + me.repo + '/' + ref + '/' + dir + '/' + name;
  const list = [raw];
  if (me.branch) {
    list.push('https://cdn.jsdelivr.net/gh/' + me.repo + '@' + ref + '/' + dir + '/' + name);
    list.push('https://raw.githack.com/' + me.repo + '/' + ref + '/' + dir + '/' + name);
    list.push('https://raw.gitmirror.com/' + me.repo + '/' + ref + '/' + dir + '/' + name);
    // Plain-HTTP relay mirrors: last resort for networks where TLS to the CDNs
    // above is blocked. They re-serve the same raw bytes.
    list.push('https://gh-proxy.com/' + raw);
    list.push('https://ghfast.top/' + raw);
  }
  return list;
}

// Never let a hung socket stall the update check: every request gets a deadline
// and the caller sees a plain-language reason instead of undici's "fetch failed".
async function fetchText(url, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms || 8000);
  try {
    const r = await fetch(url, { cache: 'no-store', signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.text();
  } catch (e) {
    const why = e && e.name === 'AbortError' ? '超时' : (e && e.cause && e.cause.code) || (e && e.code) || (e && e.message) || 'unknown';
    throw new Error(why);
  } finally {
    clearTimeout(timer);
  }
}

function mirrorName(url) {
  try { return new URL(url).host; } catch (_) { return url.slice(0, 24); }
}

function versionRank(v) {
  return String(v || '0').split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
}

function cmpVersion(a, b) {
  const x = versionRank(a);
  const y = versionRank(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d;
  }
  return 0;
}

async function readManifest(me) {
  const base = updateBase(me);
  if (!base) throw new Error('未配置更新源（GitHub 仓库或本地目录）');
  if (me.source) {
    const p = path.join(me.source, 'manifest.json');
    if (!isFile(p)) throw new Error('找不到 ' + p);
    return readJson(p);
  }
  // Every mirror is asked; a stale CDN can still serve an older manifest, so the
  // newest one wins instead of "whichever endpoint answered first".
  const sha = await resolveHead(me);
  const urls = updateUrls(me, 'manifest.json', sha);
  const errors = [];
  const got = await Promise.all(urls.map(async (url) => {
    try {
      const m = JSON.parse(await fetchText(url + (url.includes('?') ? '&' : '?') + 'ts=' + Date.now(), 9000));
      return m && m.files ? m : null;
    } catch (e) {
      errors.push(mirrorName(url) + ': ' + (e && e.message ? e.message : 'failed'));
      return null;
    }
  }));
  const list = got.filter(Boolean);
  if (!list.length) {
    throw new Error('连不上更新服务器（已试 ' + urls.length + ' 个镜像：' + errors.join('；') +
      '）。国内网络可挂代理，或把更新源换成本地目录后重试。');
  }
  list.sort((a, b) => cmpVersion(b.version, a.version));
  return list[0];
}

// ---------------------------------------------------------------- shell update
// The zip build ships Tela.exe + node; those cannot patch themselves, but the
// shell is just main.js/preload.js/package.json inside resources\app, so a small
// manifest is enough to keep a zip user current without re-downloading 100 MB.
const SHELL_DIR = (() => {
  if (!process.versions || !process.versions.electron) return '';
  const d = path.join(path.dirname(process.execPath), 'resources', 'app');
  return isFile(path.join(d, 'main.js')) ? d : '';
})();

function shellState() {
  if (!SHELL_DIR) return { available: false, version: '', reason: '在浏览器里运行，没有外壳' };
  try {
    const v = JSON.parse(fs.readFileSync(path.join(SHELL_DIR, 'version.json'), 'utf8').replace(/^\uFEFF/, '')).version || '';
    return { available: true, version: v, dir: SHELL_DIR };
  } catch (_) { return { available: true, version: '', dir: SHELL_DIR }; }
}

async function shellManifest(me) {
  if (me.source) {
    const p = path.join(me.source, 'shell', 'manifest.json');
    if (!isFile(p)) throw new Error('找不到 ' + p);
    return { manifest: JSON.parse(fs.readFileSync(p, 'utf8')), sha: '' };
  }
  const sha = await resolveHead(me);
  const urls = updateUrls(me, 'manifest.json', sha, 'shell');
  let lastErr = null;
  for (const url of urls) {
    try {
      const txt = await fetchText(url, 9000);
      const j = JSON.parse(txt);
      if (j && j.version) return { manifest: j, sha };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('拿不到外壳清单');
}

async function shellUpdate(body) {
  const me = { repo: CONFIG.updateRepo || readSelf().repo || '', branch: CONFIG.updateBranch || readSelf().branch || 'main', source: CONFIG.updateSource || '' };
  const st = shellState();
  if (!st.available) throw new Error(st.reason || '没有外壳');
  const { manifest, sha } = await shellManifest(me);
  const latest = String(manifest.version || '');
  const fresh = cmpVersion(latest, st.version) > 0;
  if (body.action === 'check' || !fresh) {
    return { ok: true, current: st.version, latest, available: fresh, files: (manifest.files || []).length };
  }
  const written = [];
  for (const f of manifest.files || []) {
    const rel = String(f.path || '');
    if (!rel || rel.includes('..')) throw new Error('清单里有非法路径：' + rel);
    const buf = await fetchEntry(me, rel.replace(/\\\\/g, '/'), f.sha256, 'shell');
    const dest = path.join(SHELL_DIR, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = dest + '.new';
    fs.writeFileSync(tmp, buf);
    fs.rmSync(dest, { force: true });
    fs.renameSync(tmp, dest);
    written.push(rel);
  }
  fs.writeFileSync(path.join(SHELL_DIR, 'version.json'), JSON.stringify({ version: latest }), 'utf8');
  return { ok: true, current: latest, latest, available: false, written, restart: true, sha };
}
async function fetchEntry(me, name, sha, prefix) {
  if (me.source) {
    const buf = fs.readFileSync(path.join(me.source, prefix || 'app', name));
    const got = crypto.createHash('sha256').update(buf).digest('hex');
    if (sha && got !== sha) throw new Error(name + ' 校验失败');
    return buf;
  }
  let lastErr = null;
  for (const url of updateUrls(me, name)) {
    try {
      const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
      const buf = Buffer.from(await r.arrayBuffer());
      const got = crypto.createHash('sha256').update(buf).digest('hex');
      if (sha && got !== sha) {
        lastErr = new Error(name + ' 校验失败 (' + url.split('/')[2] + ')');
        continue;                                        // stale mirror - try the next one
      }
      return buf;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error(name + ' 下载失败');
}

// Full local changelog (newest first) so the UI can show every version, not
// just the two lines from the manifest.
function readLocalChangelog() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'changelog.json'), 'utf8'));
    return Object.entries(raw)
      .filter(([, v]) => v && (Array.isArray(v.notes) ? v.notes.length : v.notes))
      .map(([ver, v]) => ({
        version: ver,
        released: v.released || '',
        notes: Array.isArray(v.notes) ? v.notes : String(v.notes || '').split('\n').filter(Boolean),
      }));
  } catch (e) { return []; }
}
function readLocalNotes(version) {
  try {
    const p = path.join(APP_DIR, 'changelog.json');
    if (!isFile(p)) return null;
    const all = readJson(p) || {};
    const e = all[String(version || '')];
    if (!e) return null;
    return { notes: Array.isArray(e.notes) ? e.notes : [], released: e.released || '' };
  } catch (_) { return null; }
}
async function selfUpdate(body) {
  const me = Object.assign(readSelf(), {
    repo: CONFIG.updateRepo || readSelf().repo || '',
    branch: CONFIG.updateBranch || readSelf().branch || 'main',
    source: CONFIG.updateSource || readSelf().source || '',
  });
  const action = body.action || 'check';
  try {
    const manifest = await readManifest(me);
    const current = me.version || '0.0.0';
    const latest = String(manifest.version || '0.0.0');
    const available = newer(latest, current);
    me.latest = latest;
    me.updateAvailable = available;
    me.checkedAt = new Date().toISOString();
    const shNow = shellState();
    let shellFresh = false;
    if (shNow.available) {
      try {
        const sm = await shellManifest(me);
        shellFresh = cmpVersion(String(sm.manifest.version || ''), shNow.version) > 0;
      } catch (_) {}
    }
    const anyUpdate = available || shellFresh;
    fs.writeFileSync(SELF_FILE, JSON.stringify(me, null, 2), 'utf8');
    let notesOut = manifest.notes || [];
    let releasedOut = manifest.released || '';
    if (!available) {
      const local = readLocalNotes(current);
      if (local) { notesOut = local.notes; releasedOut = local.released || releasedOut; }
    }
    if (!anyUpdate || action === 'check') {
      const history = readLocalChangelog().slice(0, 8);
      if (anyUpdate && notesOut.length) {
        history.unshift({ version: latest, released: releasedOut, notes: notesOut });
      }
      return {
        ok: true, current, latest, available: anyUpdate, ui: available, shell: shellFresh,
        shellVersion: shNow.version, files: manifest.files || {}, applied: [],
        notes: notesOut, released: releasedOut, history,
      };
    }
    const applied = [];
    // Shell first: it is the smaller half, and the app files are swapped last so
    // a half-finished run never leaves the window pointing at stale scripts.
    let shellDone = [];
    try {
      const sh = shellState();
      if (sh.available) {
        const sm = await shellManifest(me);
        const shLatest = String(sm.manifest.version || '');
        if (cmpVersion(shLatest, sh.version) > 0) {
          for (const f of sm.manifest.files || []) {
            const rel = String(f.path || '');
            if (!rel || rel.includes('..')) continue;
            const buf = await fetchEntry(me, rel.replace(/\\\\/g, '/'), f.sha256, 'shell');
            const dest = path.join(SHELL_DIR, rel);
            fs.writeFileSync(dest + '.new', buf);
            shellDone.push({ rel, dest, bytes: buf.length });
          }
          for (const f of shellDone) {
            fs.rmSync(f.dest, { force: true });
            fs.renameSync(f.dest + '.new', f.dest);
          }
          fs.writeFileSync(path.join(SHELL_DIR, 'version.json'), JSON.stringify({ version: latest }), 'utf8');
        }
      }
    } catch (e) { me.shellError = String((e && e.message) || e); }
    for (const [name, sha] of Object.entries(manifest.files || {})) {
      if (!/^[\w.-]+$/.test(name)) continue;
      const dest = path.join(APP_DIR, name);
      const buf = await fetchEntry(me, name, sha);
      fs.writeFileSync(dest + '.new', buf);
      applied.push({ name, bytes: buf.length });
    }
    // Swap only after every file has been fetched and verified.
    for (const a of applied) {
      fs.renameSync(path.join(APP_DIR, a.name + '.new'), path.join(APP_DIR, a.name));
    }
    me.version = latest;
    me.updateAvailable = false;
    fs.writeFileSync(SELF_FILE, JSON.stringify(me, null, 2), 'utf8');
    setTimeout(() => { try { process.exit(42); } catch (_) {} }, 400);
    return { ok: true, current, latest, available: true, applied, shellApplied: shellDone.length, restarting: true,
             notes: manifest.notes || [], released: manifest.released || '' };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function broadcastState() {
  broadcast({ t: 'state', state: { env: envSnapshot(), models: modelsSnapshot(), modes: modesSnapshot() } });
}

function outputsSnapshot() {
  const out = [];
  try {
    for (const e of fs.readdirSync(OUTPUTS, { withFileTypes: true })) {
      if (!e.isFile()) continue;
      if (!/\.(png|jpe?g|webp|mp4|webm|wav|mp3)$/i.test(e.name)) continue;
      const st = fs.statSync(path.join(OUTPUTS, e.name));
      out.push({
        name: e.name, size: st.size, mtimeMs: st.mtimeMs,
        kind: /\.(png|jpe?g|webp)$/i.test(e.name) ? 'image'
          : /\.(wav|mp3)$/i.test(e.name) ? 'audio' : 'video',
      });
    }
  } catch (_) { /* none */ }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

function runCapture(exe, args, timeoutMs) {
  return new Promise((resolve) => {
    let out = '', err = '', done = false;
    let child;
    try { child = spawn(exe, args, { cwd: ENV.root || APP_DIR, env: childEnv(), windowsHide: true }); }
    catch (e) { return resolve({ code: -1, out: '', err: String(e && e.message || e) }); }
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} }, timeoutMs || 60000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); resolve({ code: -1, out, err: err + String(e && e.message || e) }); } });
    child.on('close', (code) => { if (!done) { done = true; clearTimeout(timer); resolve({ code, out, err }); } });
  });
}

// ---------------------------------------------------------------- render args
// Tela only renders frame counts on the 17k+5 grid (it silently rounds anything
// else, e.g. 48 -> 56), so an integer number of seconds has to be snapped onto
// that grid and the UI reports the duration it will really get.
function snapFrames(target) {
  const t = Math.max(22, Math.round(Number(target) || 0));
  const k = Math.max(1, Math.round((t - 5) / 17));
  return 17 * k + 5;
}

// Canvas dimensions must be a multiple of 32; 1080 becomes 1088.
function snap32(v) {
  const n = Math.round(Number(v) / 32) * 32;
  return n >= 64 ? n : 64;
}

// Windows rejects \ / : * ? " < > | in file names; tela would fail to create
// the output instead of telling us why.
function sanitizeName(name) {
  const cleaned = String(name).replace(/[\\/:*?"<>|]+/g, '_').replace(/^\.+/, '').trim();
  return cleaned || 'output';
}

function buildRenderArgs(f) {
  const warnings = [];
  const args = ['render'];
  const mode = f.mode || 't2v';
  const ckpt = f.checkpoint;
  if (!ckpt) throw new Error('请选择 DiT 权重');
  const isImage = mode === 'still' || mode === 'r2i';
  args.push('--checkpoint', ckpt);

  const ditQ = f.quantDit || (/int4/i.test(ckpt) ? 'w4a8' : 'int8');
  args.push('--quant', 'dit=' + ditQ);
  if (f.vaeDec) args.push('--quant', 'vae-video-dec=' + f.vaeDec);
  if (f.preset) args.push('--preset', f.preset);

  const prompt = (f.prompt || '').trim();
  if (!prompt) throw new Error('提示词不能为空');
  args.push('--prompt', promptArg(prompt, 'pos'));
  if (f.negative && Number(f.cfg) > 1) args.push('--prompt-neg', promptArg(f.negative, 'neg'));

  if (f.width && f.height && Number(f.width) > 0 && Number(f.height) > 0) {
    const w = snap32(f.width);
    const h = snap32(f.height);
    // Stills ignore --width/--height (the image path stays on its 360x484 draft);
    // the engine only honours an explicit WxH through --size.
    if (isImage) args.push('--size', w + 'x' + h);
    else args.push('--width', String(w), '--height', String(h));
  } else if (f.size) {
    args.push('--size', f.size);
  } else if (isImage) {
    // Never let a still fall through to the engine's 360x480 draft: if the client
    // did not send a size (custom box left empty, stale app.js), pick one from the
    // tier it asked for, defaulting to 2 MP at the requested ratio.
    const [rw, rh] = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.test(String(f.ratio || ''))
      ? String(f.ratio).split(':').map(Number)
      : [16, 9];
    const mp = Number(f.tier) > 0 ? Number(f.tier) : 2;
    const w = snap32(Math.sqrt(mp * 1e6 * (rw / rh)));
    const h = snap32(w * (rh / rw));
    args.push('--size', w + 'x' + h);
    warnings.push('静帧没收到尺寸，已按 ' + mp + ' MP ' + rw + ':' + rh + ' 兜底为 ' + w + 'x' + h);
  }

  let frames;
  if (isImage) frames = 1;
  else if (Number(f.seconds) > 0) frames = snapFrames(24 * Number(f.seconds));
  else frames = Number(f.frames || 5);
  args.push('--frames', String(frames));
  if (f.fps) args.push('--fps', String(f.fps));
  if (f.steps) args.push('--steps', String(f.steps));
  if (f.sampler && f.sampler !== 'auto') args.push('--sampler', f.sampler);
  if (f.cfg) args.push('--cfg', String(f.cfg));
  if (f.shift) args.push('--shift', String(f.shift));
  // An engine preset pins the sigma schedule and, for pi-H3, the DWD adapter
  // (decoder-free head trained on top of the INT8 convrot base).
  if (f.knots) args.push('--knots', String(f.knots));
  if (f.dwd) args.push('--dwd-adapter', String(f.dwd));

  // Distilled LoRAs ship a tuned sigma schedule; the engine's auto schedule is
  // close but not identical, and upstream examples always pass it explicitly.
  const distilled = (f.loras || []).map((l) => String((l && l.name) || l)).join(' ');
  const steps = Number(f.steps) || 0;
  if (!isImage && /8step/i.test(distilled) && steps === 8 && !f.knots) {
    const TURBO8 = '1.0,0.976744,0.947368,0.909091,0.857143,0.782609,0.666667,0.461538,0.0';
    args.push('--knots', TURBO8);
    const si = args.indexOf('--shift');
    if (si < 0) args.push('--shift', '6/3');
    else if (String(args[si + 1]) === '12/3') args[si + 1] = '6/3';
  }
  args.push('--seed', String(f.seed === '' || f.seed == null ? -1 : f.seed));

  // :fold cannot apply to a self-contained INT4/NVFP4 checkpoint; :branch is the
  // supported path there (the engine rejects it otherwise).
  const quantized = /(int4|nvfp4)/i.test(ckpt);
  const loras = Array.isArray(f.loras) ? f.loras.filter((l) => l && l.name) : [];
  if (loras.length === 0) args.push('--lora', 'none');
  for (const l of loras) {
    const strength = l.strength === '' || l.strength == null ? 1 : Number(l.strength);
    const how = l.how || (quantized ? 'branch' : 'fold');
    args.push('--lora', l.name + ':' + strength + ':' + how);
  }

  if (!isImage && f.audio) args.push('--audio', f.audio);

  const refs = Array.isArray(f.refs) ? f.refs.filter((r) => r && r.path) : [];
  for (const r of refs) args.push('--ref', pathArg(r.path) + (r.size ? ':' + r.size : ''));
  if (f.firstFrame) args.push('--first-frame', pathArg(f.firstFrame));
  if (f.lastFrame) args.push('--last-frame', pathArg(f.lastFrame));
  if (f.refmod) args.push('--refmod', /[\\/]/.test(f.refmod) ? pathArg(f.refmod) : f.refmod);
  if (f.refTokens && f.refTokens !== 'full') args.push('--ref-tokens', f.refTokens);

  if (f.canvas) args.push('--canvas', pathArg(f.canvas));
  if (f.mask) args.push('--mask', pathArg(f.mask));
  if (f.denoise != null && f.denoise !== '') args.push('--denoise', String(f.denoise));
  if (f.facefix) args.push('--facefix');

  if (f.vram) args.push('--vram-budget', f.vram);
  if (f.gpuLimit) args.push('--gpu-limit', f.gpuLimit);
  if (f.cudaGraph && f.cudaGraph !== 'auto') args.push('--cuda-graph', f.cudaGraph);
  if (f.qkvChunk) args.push('--qkv-chunk', f.qkvChunk);
  if (f.crf) args.push('--crf', String(f.crf));
  if (f.pixFmt) args.push('--pix-fmt', f.pixFmt);
  if (f.windowFrames) args.push('--window-frames', String(f.windowFrames));
  if (f.windowOverlap) args.push('--window-overlap', String(f.windowOverlap));
  if (f.windowBlend) args.push('--window-blend', f.windowBlend);

  args.push('--preview', f.preview ? 'on' : 'off');

  const ext = isImage ? '.png' : '.mp4';
  const d = new Date();
  const p2 = (x) => String(x).padStart(2, '0');
  const stamp = '' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-'
    + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
  const seedTag = (f.seed === '' || f.seed == null || Number(f.seed) < 0) ? 'rnd' : String(f.seed);
  const wanted = sanitizeName(((f.outName || '').trim()) || ('tela-' + stamp + '-s' + seedTag + ext));
  // the engine receives -o through the same ANSI argv, so a Chinese file name
  // has to be written under an ASCII alias and renamed once the render lands.
  const ascii = NONASCII.test(wanted)
    ? 'tela-' + stamp + '-s' + seedTag + '-' + crypto.createHash('sha1').update(wanted, 'utf8').digest('hex').slice(0, 6) + ext
    : wanted;
  args.push('-o', path.join(OUTPUTS, ascii));
  return { args, outName: wanted, tempName: ascii, warnings };
}

// ---------------------------------------------------------------- http
function json(res, code, body) {
  const s = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > (limit || 64 * 1024 * 1024)) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// One place to decode a JSON body: a bad payload becomes a readable 400 instead of
// an opaque "[object Object] is not valid JSON" stack trace.
async function readJsonBody(req, limit) {
  const text = (await readBody(req, limit)).toString('utf8').trim() || '{}';
  try {
    return JSON.parse(text);
  } catch (_) {
    const e = new Error('请求体不是合法 JSON（' + text.slice(0, 40) + '）');
    e.status = 400;
    throw e;
  }
}

function serveFile(req, res, file) {
  let st;
  try { st = fs.statSync(file); } catch (_) { res.writeHead(404); res.end('not found'); return; }
  if (!st.isFile()) { res.writeHead(404); res.end('not found'); return; }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      const start = m[1] ? parseInt(m[1], 10) : 0;
      const end = m[2] ? parseInt(m[2], 10) : st.size - 1;
      if (start >= st.size || end >= st.size || start > end) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + st.size });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': type, 'Content-Length': end - start + 1,
        'Content-Range': 'bytes ' + start + '-' + end + '/' + st.size,
        'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
      });
      streamOut(req, res, file, { start, end });
      return;
    }
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
  streamOut(req, res, file, {});
}

// A read that fails half-way (file deleted while the preview plays, or EPERM on
// a rewrite) must end the response, not the server.
function streamOut(req, res, file, opts) {
  const rs = fs.createReadStream(file, opts);
  rs.on('error', (e) => {
    noteError('stream ' + path.basename(file), e);
    try { res.destroy(); } catch (_) {}
  });
  res.on('close', () => { try { rs.destroy(); } catch (_) {} });
  rs.pipe(res);
}

function safeUnder(base, p) {
  const full = path.resolve(base, p);
  const rel = path.relative(base, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return full;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const p = u.pathname;
  try {
    if (p === '/' || p === '/index.html') return serveFile(req, res, path.join(__dirname, 'index.html'));
    if (p === '/app.css') return serveFile(req, res, path.join(__dirname, 'app.css'));
    if (p === '/app.js') return serveFile(req, res, path.join(__dirname, 'app.js'));
    // assets shipped next to the sources (intro video, icons, …)
    if (/\.(mp4|webm|png|jpe?g|svg|ico|woff2?|ttf)$/i.test(p) && !p.includes('..')) {
      const asset = path.join(__dirname, path.basename(p));
      if (fs.existsSync(asset)) return serveFile(req, res, asset);
    }

    if (p === '/api/state') {
      return json(res, 200, {
        version: currentVersion(),
        versions: listVersions(),
        models: modelsSnapshot(),
        modes: modesSnapshot(),
        env: envSnapshot(),
        selfUpdate: selfUpdateState(),
    shell: shellState(),
      llm: CONFIG.llm ? { baseUrl: CONFIG.llm.baseUrl || '', model: CONFIG.llm.model || '' } : null,
        outputs: outputsSnapshot().slice(0, 200),
        job: snapJob(),
        audioNorm: CONFIG.audioNorm !== false,
        perf: perfSnapshot(),
    req: reqSnapshot(),
        running: !!(job && job.status === 'running'),
      });
    }

    if (p === '/api/config' && req.method === 'POST') {
      const body = await readJsonBody(req);
      // `models` may be one folder or several: people keep weights split across
      // a ComfyUI install and its shared folder, so accept a list and merge it.
      if (Array.isArray(body.models)) {
        const dirs = [];
        for (const raw of body.models) {
          const v = typeof raw === 'string' ? raw.trim() : '';
          if (!v) continue;
          if (!isDir(v)) return json(res, 400, { error: '路径不存在：' + v });
          if (!dirs.includes(v)) dirs.push(v);
        }
        if (dirs.length === 1) CONFIG.models = dirs[0];
        else if (dirs.length > 1) CONFIG.models = dirs;
        else delete CONFIG.models;
      }
      for (const k of ['telaRoot', 'models', 'outputs']) {
        if (typeof body[k] === 'string' && body[k].trim()) {
          let val = body[k].trim();
          if (k === 'telaRoot') {
            // Accept the inner bin folder, the exe itself, or a folder that
            // merely contains the unpacked release.
            if (isFile(val)) val = path.dirname(val);
            if (path.basename(val).toLowerCase() === 'bin' && isFile(path.join(val, 'tela.exe'))) val = path.dirname(val);
          }
          if (!isDir(val) && !isFile(val)) return json(res, 400, { error: '路径不存在：' + val });
          CONFIG[k] = val;
        }
      }
      if (typeof body.audioNorm === 'boolean') CONFIG.audioNorm = body.audioNorm;
      if (body.llm && typeof body.llm === 'object') {
        const llm = {};
        for (const k of ['baseUrl', 'model', 'apiKey']) {
          if (typeof body.llm[k] === 'string' && body.llm[k].trim()) llm[k] = body.llm[k].trim();
        }
        if (Object.keys(llm).length) CONFIG.llm = llm; else delete CONFIG.llm;
      }
      if (body.autodetect) { delete CONFIG.telaRoot; delete CONFIG.models; }
      saveConfig();
      resolveEnv();
      if (TELA) { ENV.version = currentVersion(); }
      broadcastState();
      return json(res, 200, { env: envSnapshot(), models: modelsSnapshot(), modes: modesSnapshot() });
    }

    if (p === '/api/scan' && req.method === 'POST') {
      const found = scanDiskFor();
      // Fold in the directories we already know about: a deep scan can miss a
      // model folder that is nested beside the engine, and the user still wants
      // to tick it.
      const seen = new Set(found.models || []);
      const extra = probeModelDirs(ENV.root || '').concat(ENV.models ? [ENV.models] : []);
      const selfDir = path.join(DATA_DIR, 'modelroot');
      for (const d of extra) {
        // Never offer our own merged view: picking it would nest it into itself.
        if (d && isDir(d) && path.resolve(d) !== path.resolve(selfDir)) seen.add(d);
      }
      const models = [...seen].slice(0, 12);
      return json(res, 200, { ok: true, engine: found.engine || [], models });
    }
    if (p === '/api/discover' && req.method === 'POST') {
      delete CONFIG.telaRoot;
      resolveEnv();
      broadcastState();
      return json(res, 200, { env: envSnapshot(), models: modelsSnapshot(), modes: modesSnapshot() });
    }

    if (p === '/api/shell-update' && req.method === 'POST') {
      const body = await readJsonBody(req);
      try {
        return json(res, 200, await shellUpdate(body));
      } catch (e) {
        return json(res, 400, { error: String(e.message || e) });
      }
    }

    if (p === '/api/self-update' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return json(res, 200, await selfUpdate(body));
    }


    if (p === '/api/doctor') {
      const r = await runCapture(TELA, ['doctor'], 90000);
      return json(res, 200, { code: r.code, text: (r.out + r.err).replace(/\r/g, '') });
    }

    if (p === '/api/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 2000\n\n');
      clients.add(res);
      if (job) {
        send(res, { t: 'state', job: snapJob() });
        for (const line of job.log.slice(-400)) send(res, { t: 'log', id: job.id, line });
      }
      const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch (_) {} }, 15000);
      req.on('close', () => { clearInterval(hb); clients.delete(res); });
      return;
    }

    if (p === '/api/run' && req.method === 'POST') {
      if (job && job.status === 'running') return json(res, 409, { error: '已有任务在运行' });
      const body = await readJsonBody(req);
      let built;
      try { built = buildRenderArgs(body); }
      catch (e) { return json(res, 400, { error: String(e.message || e) }); }
      startJob('render', built.outName, TELA, built.args, { outputName: built.outName, tempName: built.tempName });
      for (const w of (built.warnings || [])) {
        job.log.push('!' + w);
        try { fs.appendFileSync(job.logPath, '!' + w + '\n'); } catch (_) {}
      }
      return json(res, 200, { job: snapJob() });
    }

    if (p === '/api/preview-args' && req.method === 'POST') {
      const body = await readJsonBody(req);
      try {
        const built = buildRenderArgs(body);
        return json(res, 200, {
          args: built.args, outName: built.outName,
          frames: Number(argOf(built.args, 'frames') || 0),
          width: argOf(built.args, 'width'), height: argOf(built.args, 'height'),
          size: argOf(built.args, 'size'),
        });
      } catch (e) { return json(res, 400, { error: String(e.message || e) }); }
    }

    if (p === '/api/cancel' && req.method === 'POST') {
      return json(res, 200, { stopped: stopJob() });
    }

    if (p === '/api/update' && req.method === 'POST') {
      if (job && job.status === 'running') return json(res, 409, { error: '已有任务在运行' });
      const body = await readJsonBody(req);
      const action = body.action === 'run' ? 'run' : 'check';
      const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', UPDATE_PS1];
      // Portable UI: the tela runtime may live outside this folder, so tell the
      // script where it is instead of letting it guess from its own location.
      if (RUNTIME && path.dirname(RUNTIME) !== APP_DIR) args.push('-RuntimeRoot', RUNTIME);
      if (action === 'check') args.push('-Check');
      if (body.force) args.push('-Force');
      if (body.keep) args.push('-Keep', String(body.keep));
      startJob('update', action === 'check' ? '检查更新' : '升级', 'powershell.exe', args, { action });
      return json(res, 200, { job: snapJob() });
    }

    if (p === '/api/select-dir' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const target = body.file ? path.join(OUTPUTS, path.basename(body.file)) : OUTPUTS;
      execFile('explorer.exe', ['/select,', target], () => {});
      return json(res, 200, { ok: true });
    }

    if (p === '/api/reveal' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const map = { outputs: OUTPUTS, models: MODELS, inputs: INPUTS, runtime: RUNTIME, logs: LOGS };
      const dir = map[body.which] || OUTPUTS;
      execFile('explorer.exe', [dir], () => {});
      return json(res, 200, { ok: true });
    }

    if (p === '/api/polish' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const brief = (body.brief || '').trim();
      if (!brief) return json(res, 400, { error: '先写一句你想拍的东西' });
      try {
        const r = await polishPrompt(brief, body.mode || 't2v', body.refs || 0, body.shots || 3, !!body.longTake, body.secs || 0);
        return json(res, 200, r);
      } catch (e) {
        return json(res, 200, { ok: true, via: 'template', warning: e.message, text: templatePrompt(brief, body.mode || 't2v', body.refs || 0, body.shots || 3, !!body.longTake, body.secs || 0) });
      }
    }
    if (p === '/api/feedback' && req.method === 'POST') {
      // Preferred: post straight into the repo's Issues with the relay token, so
      // the reporter needs no account at all. Always keep a local Markdown copy,
      // and always tell the caller *what happened* - a silent fallback reads as
      // "the button is broken" to someone on the other end.
      const body = await readJsonBody(req, 512 * 1024);
      const title = String(body.title || 'feedback').slice(0, 120);
      const text = String(body.text || '');
      const dir = path.join(DATA_DIR, 'feedback');
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
      const file = path.join(dir, 'feedback-' + stamp + '.md');
      fs.writeFileSync(file, '# ' + title + '\n\n' + text + '\n', 'utf8');
      const relay = readRelay();
      if (!relay) {
        return json(res, 200, {
          ok: false, via: 'file', path: file, dir, code: 'no-token',
          relayMissing: true,
          message: '这台机器没有配置反馈通道（缺 token），反馈只存在本地',
          hint: '把内容复制发给作者，或让作者把 relay.json 放进程序目录后再试。',
        });
      }
      try {
        const sent = await postIssue(title, text);
        return json(res, 200, { ok: true, via: 'relay', path: file, dir, issue: sent });
      } catch (e) {
        return json(res, 200, {
          ok: false, via: 'file', path: file, dir,
          code: e.code || 'unknown', message: e.message, hint: e.hint || '',
          repo: relay.repo,
        });
      }
    }

    if (p === '/api/feedback/status') {
      const relay = readRelay();
      return json(res, 200, { configured: !!relay, repo: relay ? relay.repo : (CONFIG.updateRepo || ''), sourceFile: relay ? relay.file : '' });
    }

    if (p === '/api/feedback/test' && req.method === 'POST') {
      return json(res, 200, await probeRelay());
    }

    if (p === '/api/relay') {
      if (req.method === 'GET') {
        const relay = readRelay();
        return json(res, 200, { configured: !!relay, repo: relay ? relay.repo : (CONFIG.updateRepo || '') });
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        const repo = String(body.repo || CONFIG.updateRepo || readSelf().repo || '');
        const file = saveRelay(body.token || '', repo);
        return json(res, 200, { ok: true, configured: !!readRelay(), file });
      }
    }

    if (p === '/api/upload' && req.method === 'POST') {
      const name = path.basename(u.searchParams.get('name') || 'upload.bin');
      const data = await readBody(req);
      fs.writeFileSync(path.join(INPUTS, name), data);
      const full = path.join(INPUTS, name);
      const rel = path.basename(full);
      return json(res, 200, { path: full, name, rel, size: data.length });
    }

    if (p === '/api/poster') {
      const rel = u.searchParams.get('p') || '';
      const cands = [safeUnder(RUNTIME, rel), safeUnder(INPUTS, rel), safeUnder(OUTPUTS, rel)].filter(Boolean);
      const full = cands.find((f) => fs.existsSync(f));
      if (!full) return json(res, 404, { error: 'missing' });
      if (!/\.(mp4|webm|mov|mkv|avi)$/i.test(full)) return serveFile(req, res, full);
      posterFor(full).then((dest) => {
        if (!dest) return json(res, 404, { error: 'no frame' });
        let data;
        try { data = fs.readFileSync(dest); } catch (_) { return json(res, 404, { error: 'missing' }); }
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': data.length,
          'Cache-Control': 'public, max-age=604800' });
        res.end(data);
      }).catch(() => json(res, 500, { error: 'poster failed' }));
      return;
    }
    if (p === '/api/thumb') {
      const rel = u.searchParams.get('p') || '';
      const want = parseInt(u.searchParams.get('w') || '360', 10) || 360;
      const w = Math.max(120, Math.min(1200, want));
      const cands = [safeUnder(RUNTIME, rel), safeUnder(INPUTS, rel), safeUnder(OUTPUTS, rel)].filter(Boolean);
      const full = cands.find((f) => fs.existsSync(f));
      if (!full) return json(res, 404, { error: 'missing' });
      if (!/\.(png|jpe?g|webp|gif|bmp|mp4|webm|mov|mkv|avi)$/i.test(full)) return serveFile(req, res, full);
      thumbFor(full, w).then((dest) => {
        if (!dest) { try { return serveFile(req, res, full); } catch (_) { return; } }
        let data;
        try { data = fs.readFileSync(dest); } catch (_) { try { return serveFile(req, res, full); } catch (_) { return; } }
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': data.length,
          'Cache-Control': 'public, max-age=604800' });
        res.end(data);
      }).catch(() => { try { serveFile(req, res, full); } catch (_) {} });
      return;
    }

    if (p === '/api/file') {
      const rel = u.searchParams.get('p') || '';
      const cands = [safeUnder(RUNTIME, rel), safeUnder(INPUTS, rel), safeUnder(OUTPUTS, rel)].filter(Boolean);
      const full = cands.find((f) => fs.existsSync(f)) || cands[0];
      if (!full) return json(res, 400, { error: 'bad path' });
      return serveFile(req, res, full);
    }

    if (p === '/api/delete' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const full = safeUnder(OUTPUTS, path.basename(body.file || ''));
      if (!full) return json(res, 400, { error: 'bad path' });
      try { fs.unlinkSync(full); return json(res, 200, { ok: true }); }
      catch (e) { return json(res, 400, { error: String(e.message || e) }); }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  } catch (e) {
    try { json(res, e && e.status ? e.status : 500, { error: String(e && e.message || e) }); } catch (_) { /* headers sent */ }
  }
});

function openBrowser(url) {
  execFile('cmd.exe', ['/c', 'start', '', url], { windowsVerbatimArguments: true }, () => {});
}

const portArg = process.argv.find((a) => /^--port=\d+$/.test(a));
const wantPort = parseInt(process.env.TELA_UI_PORT || (portArg ? portArg.split('=')[1] : '7788'), 10);
const shouldOpen = (process.argv.includes('--open') || process.env.TELA_UI_OPEN === '1')
  && process.env.TELA_UI_NO_OPEN !== '1';

function listen(port, attempt) {
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && attempt < 12) listen(port + 1, attempt + 1);
    else { console.error('server error:', e.message); process.exit(1); }
  });
  server.listen(port, '127.0.0.1', () => {
    const url = 'http://127.0.0.1:' + port + '/';
    console.log('TELA UI  ->  ' + url);
    console.log('runtime  ->  ' + RUNTIME);
    console.log('version  ->  v' + currentVersion());
    if (shouldOpen) openBrowser(url);
    setTimeout(samplePerf, 300);
    setInterval(samplePerf, 1000);
  });
}
listen(wantPort, 0);

process.on('SIGINT', () => { stopJob(); process.exit(0); });
process.on('SIGTERM', () => { stopJob(); process.exit(0); });

// Last line of defence. Background work (job close, audio normalising, thumb
// cache, SSE fan-out) runs outside the request try/catch, so one bad filesystem
// state used to take the whole window down with it. Log it and stay up.
process.on('uncaughtException', (e) => { noteError('uncaught', e); });
process.on('unhandledRejection', (e) => { noteError('unhandledRejection', e); });
