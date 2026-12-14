// TELA 控制台 - front end. Vanilla JS, no build step.
'use strict';

const $ = (id) => document.getElementById(id);
const S = {
  samplerTouched: false,
  audioTouched: false,
  version: '—',
  models: null,
  outputs: [],
  job: null,
  mode: 't2v',
  engine: '',
  knots: '',
  dwd: '',
  loras: [],   // {name, strength, how}
  refs: [],    // {kind, path, name}
  startedAt: 0,
  timer: null,
  sse: null,
  galleryFilter: 'all',
};

const RATIOS = [
  ['16:9', 16, 9], ['9:16', 9, 16], ['1:1', 1, 1], ['4:3', 4, 3],
  ['3:4', 3, 4], ['3:2', 3, 2], ['2:3', 2, 3], ['21:9', 21, 9],
];
const VIDEO_TIERS = [
  ['0.4', '快速 · 0.4 MP'],
  ['0.92', '标准 · 0.92 MP'],
  ['1.6', '高清 · 1.6 MP'],
  ['2.09', '1080P 2.09MP'],
  ['custom', '自定义 W×H…'],
];
const IMAGE_TIERS = [
  ['1', '1 MP'],
  ['2', '2 MP 推荐'],
  ['4', '4 MP'],
  ['16', '16 MP'],
  ['custom', '自定义 W×H…'],
];

// tela only accepts 17k+5 frames; canvas sides must be a multiple of 32.
function snap32(v) {
  const n = Math.round((Number(v) || 0) / 32) * 32;
  return n >= 64 ? n : 64;
}
function snapFrames(target) {
  const t = Math.max(22, Math.round(Number(target) || 0));
  const k = Math.max(1, Math.round((t - 5) / 17));
  return 17 * k + 5;
}

// Keep the aspect ratio exact-ish while both sides stay on the 32 grid: the
// width follows the requested area, the height follows the width.
function sizeFor(rw, rh, mp) {
  const r = rw / rh;
  const w = snap32(Math.sqrt(mp * 1e6 * r));
  const h = snap32(w / r);
  return { w, h, mp: (w * h) / 1e6 };
}

function toast(msg, isErr) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast show' + (isErr ? ' err' : '');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.className = 'toast'; }, isErr ? 5200 : 2600);
}

function fmtBytes(n) {
  if (!n && n !== 0) return '—';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}
function fmtTime(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return (m ? m + 'm ' : '') + String(r).padStart(m ? 2 : 1, '0') + 's';
}
function fmtDate(ms) {
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

// ------------------------------------------------------------------ api
async function api(path, opts) {
  const o = Object.assign({ headers: { 'Content-Type': 'application/json' } }, opts || {});
  // Accept plain objects: fetch would otherwise stringify them to "[object Object]".
  if (o.body && typeof o.body !== 'string' && !(o.body instanceof FormData) && !(o.body instanceof Blob)) {
    o.body = JSON.stringify(o.body);
  }
  const r = await fetch(path, o);
  const txt = await r.text();
  let data = null;
  try { data = txt ? JSON.parse(txt) : null; } catch (_) { data = { error: txt }; }
  if (!r.ok) throw new Error((data && data.error) || ('HTTP ' + r.status));
  return data;
}

// ------------------------------------------------------------------ state
async function loadState() {
  const st = await api('/api/state');
  S.version = st.version;
  S.models = st.models;
  setTimeout(() => { try { ensureTurboLora(); } catch (_) {} }, 0);
  S.modes = st.modes || [];
  S.env = st.env || {};
  S.outputs = st.outputs || [];
  S.job = st.job;
  $('badge-version').textContent = st.version ? 'v' + st.version : '未安装引擎';
  $('badge-version').className = 'st ok';
  const totalOut = S.outputs.reduce((a, b) => a + (b.size || 0), 0);
  $('badge-disk').textContent = '产物 ' + S.outputs.length + ' 个 · ' + fmtBytes(totalOut);
  $('upd-current').textContent = st.version ? 'v' + st.version : '未找到引擎';

  applyEnv(st.env || {});
  applyModes(S.modes);
  if (st.selfUpdate) applySelfUpdate(st.selfUpdate);
  renderShell(st.shell);
  fillModels(st.models);
  renderVersions(st.versions || []);
  renderGallery();
  renderRecent();
  if (st.job) applyJob(st.job, true);
  if (st.perf) applyPerf(st.perf);
  if (st.req) applyReq(st.req);
  if ($('audioNorm')) $('audioNorm').checked = st.audioNorm !== false;
  updateCmdPreview();
}

// ------------------------------------------------------- missing-model checklist
// Presets pin exact files; for a friend who only grabbed the Ref2VA family this
// is the difference between "why did it fail" and a link they can click.
function applyReq(req) {
  const card = $('req-card');
  if (!card) return;
  const miss = (req && req.missing) || [];
  if (!miss.length) { card.classList.add('hidden'); return; }
  card.classList.remove('hidden');
  $('req-title').textContent = '缺 ' + miss.length + ' 个模型文件（' + (req.broken || []).length + ' 个方案不可用）';
  $('req-sub').textContent = '下载后放到下面写的目录里，文件名不要改；放好点右上角「刷新」。';
  const box = $('req-list');
  box.innerHTML = '';
  for (const it of miss) {
    const row = document.createElement('div');
    row.className = 'reqrow';
    row.innerHTML =
      '<div class="reqinfo"><b>' + esc(it.name) + '</b>'
      + '<span class="reqnote">' + esc(it.note || '') + ' · ' + fmtBytes(it.size) + '</span>'
      + '<span class="reqdest">放到 ' + esc(it.dest) + '</span></div>'
      + '<div class="reqact"><button class="btn mini primary" data-url="' + esc(it.url) + '">打开下载页</button>'
      + '<button class="btn mini ghost" data-copy="' + esc(it.url) + '">复制地址</button></div>';
    box.appendChild(row);
  }
  box.querySelectorAll('[data-url]').forEach((b) => { b.onclick = () => window.open(b.dataset.url, '_blank'); });
  box.querySelectorAll('[data-copy]').forEach((b) => {
    b.onclick = async () => { await copyText(b.dataset.copy); toast('地址已复制'); };
  });
  const all = $('btn-copy-missing');
  if (all) all.onclick = async () => { await copyText(miss.map((x) => x.url).join('\n')); toast('已复制 ' + miss.length + ' 个地址'); };
}
// The UI is shipped on its own, so tell the user what it found (or what it is
// missing) instead of failing at render time.
// Engine updates only make sense for a runtime\current install: a bare release
// folder or a source checkout has to be replaced/rebuilt by hand.
function syncEngineUpdate(env) {
  const btn = document.getElementById('btn-do-update');
  const chk = document.getElementById('btn-check-update');
  if (!btn) return;
  const ok = env && env.engineLayout === 'managed' && env.hasUpdateScript;
  btn.disabled = !ok;
  btn.title = ok ? '' : (env && env.engineLayout === 'bare'
    ? '解压版引擎：请下载新版 release 压缩包覆盖'
    : env && env.engineLayout === 'source'
      ? '源码目录：请自行编译更新'
      : '缺少 deploy/update.ps1');
  if (chk) chk.disabled = !ok;
}

function applyEnv(env) {
  S.env = env;
  syncEngineUpdate(env);
  const chip = $('env-chip');
  if (!chip) return;

  // The banner used to eat a whole row above the form. Everything it said is
  // still one hover away, but the visible surface is just the health state.
  chip.classList.remove('ok', 'warn', 'bad');
  chip.onclick = null;

  if (!env.found) {
    chip.classList.add('bad');
    chip.innerHTML = '<span class="dot bad"></span><span>未安装</span>';
    chip.title = '没有找到 tela 运行目录' + (env.sourceTree ? '\n识别到源码目录，但没有编译好的 tela.exe' : '')
      + '\n点这里指定目录或自动扫描';
    chip.onclick = () => switchView('env');
    return;
  }

  chip.onclick = () => switchView('env');
  const warn = env.engineLayout === 'bare' || env.engineLayout === 'source' || !env.hasUpdateScript;
  chip.classList.add(warn ? 'warn' : 'ok');
  chip.innerHTML = '<span class="dot ' + (warn ? 'warn' : 'ok') + '"></span><span>' + (warn ? '可用' : '就绪') + '</span>';
  const lines = ['引擎 ' + env.exe.replace(/\\bin\\tela\.exe$/i, ''), '模型 ' + env.models];
  if (env.modelRoots && env.modelRoots.length > 1) lines.push('合并 ' + env.modelRoots.length + ' 个模型目录');
  if (env.engineLayout === 'bare') lines.push('解压版引擎：引擎升级需下载新版压缩包，界面仍可自动更新');
  if (env.engineLayout === 'source') lines.push('源码目录：引擎需自行编译更新，界面仍可自动更新');
  if (!env.hasUpdateScript) lines.push('缺少 deploy/update.ps1，引擎升级不可用');
  chip.title = lines.join('\n');
  chip.onclick = () => switchView('env');
}
// A friend may only have downloaded the Ref2VA family; grey out what cannot run.
function applyModes(modes) {
  for (const b of $('modes').children) {
    const m = modes.find((x) => x.id === b.dataset.mode);
    const ok = !m || m.ready;
    b.classList.toggle('disabled', !ok);
    b.title = ok ? '' : (m.reason || '缺少权重');
  }
  // If the saved mode cannot run on this machine, land on one that can.
  const cur = $('modes').querySelector('button.on');
  if (cur && cur.classList.contains('disabled')) {
    const pick = [...$('modes').children].find((b) => !b.classList.contains('disabled'));
    if (pick) setMode(pick.dataset.mode);
  }
  const note = $('mode-note');
  if (note) {
    const bad = modes.filter((m) => m.ready === false).map((m) => m.label);
    if (bad.length) { note.textContent = '这台机器缺权重，暂不可用：' + bad.join('、'); note.classList.remove('hidden'); }
    else { note.textContent = ''; note.classList.add('hidden'); }
  }
}

function applySelfUpdate(su) {
  const uv = document.getElementById('ui-ver');
  if (uv && su && su.version) uv.textContent = 'UI ' + su.version;
  const src = document.getElementById('self-source');
  if (src) src.textContent = su && su.configured ? '更新源 · ' + (su.repo || '') + '@' + (su.branch || 'main') : '更新源未配置';
  S.self = su;
  const el = $('self-version');
  const note = $('self-note');
  if (el) el.textContent = '界面 v' + (su.version || '0.0.0');
  if (note) {
    if (!su.configured) {
      note.className = 'hint warn';
      note.textContent = '未配置更新源：在 app\\version.json 里填 repo（GitHub owner/name）后即可自动更新界面源码。';
    } else if (su.updateAvailable) {
      note.className = 'hint ok';
      note.textContent = '发现新版本 v' + su.latest + '，点“更新界面”即可拉取。';
    } else {
      note.className = 'hint';
      note.textContent = '已是最新（' + (su.repo || su.source) + ' · ' + (su.branch || 'main') + '）';
    }
  }
}

// The UI and the Electron shell ship as one bundle, so the update page only
// talks about "界面"; the shell files under resources\app are patched in the same
// run and the window comes back from a fresh process.
function renderShell(sh) {
  S.shell = sh || {};
  const uv = $('ui-ver');
  if (uv && S.self && S.self.version) uv.textContent = 'UI ' + S.self.version;
}

async function shellAction(action) {
  // Kept as a thin alias so old shortcuts keep working; the merged channel lives
  // in selfUpdate() and updates resources\app together with app\.
  return selfUpdate(action);
}

function fillModels(m) {
  // checkpoint select, grouped
  const sel = $('checkpoint');
  const prev = sel.value;
  sel.innerHTML = '';
  const groups = [
    ['视频 · FL2VA (文/首帧)', m.diffusion_models.filter((x) => /fl2/i.test(x.name))],
    ['视频 · Ref2VA (参考图)', m.diffusion_models.filter((x) => /ref2/i.test(x.name))],
    ['图像 · Image', m.diffusion_models.filter((x) => /image/i.test(x.name))],
    ['其它', m.diffusion_models.filter((x) => !/fl2|ref2|image/i.test(x.name))],
  ];
  for (const [label, list] of groups) {
    if (!list.length) continue;
    const og = document.createElement('optgroup');
    og.label = label;
    for (const it of list) {
      const o = document.createElement('option');
      o.value = it.name;
      const mt = ckptMeta(it.name);
      o.textContent = it.name.replace(/\.safetensors$/i, '')
        + '  ·  ' + mt.quant + '  ·  ' + fmtBytes(it.size)
        + (mt.vendor === 'third' ? '  ·  第三方' : '');
      og.appendChild(o);
    }
    sel.appendChild(og);
  }
  if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  else pickDefaultCheckpoint();
  sel.title = sel.value;
  renderCkptFit();

  // lora select (H3-relevant first)
  const lp = $('loraPick');
  const lprev = lp.value;
  lp.innerHTML = '';
  const rel = (n) => /minimax|h3|MMH3/i.test(n);
  const sorted = m.loras.slice().sort((a, b) => (rel(b.name) ? 1 : 0) - (rel(a.name) ? 1 : 0));
  for (const it of sorted) {
    const o = document.createElement('option');
    o.value = it.name;
    o.textContent = (rel(it.name) ? '★ ' : '') + it.name.replace(/\.safetensors$/i, '');
    lp.appendChild(o);
  }
  if (lprev && [...lp.options].some((o) => o.value === lprev)) lp.value = lprev;

  renderModelGrid(m);
  renderModelWarning(m);
}

function pickDefaultCheckpoint() {
  const list = S.models ? S.models.diffusion_models : [];
  const want = {
    t2v: /fl2va/i, i2v: /fl2va/i, flf2v: /fl2va/i,
    ref2va: /ref2va/i, refv2v: /ref2va/i, r2i: /ref2va/i, still: /image/i,
  }[S.mode] || /fl2va/i;
  const hit = list.find((x) => want.test(x.name));
  if (hit) $('checkpoint').value = hit.name;
}

function renderModelWarning(m) {
  const box = $('model-warning');
  if (!m) { box.innerHTML = ''; return; }
  const need = ['diffusion_models', 'vae', 'text_encoders'];
  const missing = need.filter((k) => !(m[k] && m[k].length));
  let html = '';
  if (!m.encoder.int4) {
    html += '<div class="warnbox">⚠ 未找到 INT4 文本编码器 <code>qwen3vl_32b_minimax_h3_int4.safetensors</code>，'
      + '引擎会回退到 NVFP4/INT8，首次编码会慢 6 倍以上。</div>';
  } else {
    html += '<div class="okbox">✓ 核心权重就位：INT4 文本编码器 + ' + m.diffusion_models.length + ' 个 DiT + '
      + m.vae.length + ' 个 VAE。模型目录直连 ComfyUI（只读引用，不复制）。</div>';
  }
  if (missing.length) html += '<div class="warnbox">⚠ 目录为空：' + missing.join(', ') + '</div>';
  box.innerHTML = html;
}

function renderModelGrid(m) {
  const grid = $('model-grid');
  if (!m) { grid.innerHTML = ''; return; }
  const groups = [
    ['DiT 权重', m.diffusion_models],
    ['VAE', m.vae],
    ['文本编码器', m.text_encoders],
    ['LoRA', m.loras],
    ['RefMod', m.refmods],
  ];
  let html = '';
  for (const [title, list] of groups) {
    html += '<div class="panel"><h3>' + title + ' <span class="hint">' + list.length + '</span></h3>';
    if (!list.length) html += '<div class="hint">（空）</div>';
    for (const it of list) {
      html += '<div class="mrow"><span class="nm" title="' + esc(it.name) + '">' + esc(it.name.replace(/\.safetensors$/i, ''))
        + '</span><span class="sz">' + fmtBytes(it.size) + '</span></div>';
    }
    html += '</div>';
  }
  if (m.presets && m.presets.length) {
    html += '<div class="panel"><h3>预设 <span class="hint">' + m.presets.length + '</span></h3>';
    for (const it of m.presets) html += '<div class="mrow"><span class="nm">' + esc(it) + '</span></div>';
    html += '</div>';
  }
  html += compatTable(m);
  grid.innerHTML = html;
  wireCompat();
}

// 「权重 × 加速方案」矩阵：把所有能跑的组合一次列全（含第三方权重）
function compatTable(m) {
  const ck = (m && m.diffusion_models) || [];
  if (!ck.length) return '';
  const heads = FIT.map((f) => '<th title="' + esc(f.why) + '">' + esc(f.label) + '</th>').join('');
  let rows = '';
  for (const it of ck) {
    const mt = ckptMeta(it.name);
    const cells = ckptPresets(it.name).map((f) => {
      const t = f.status === 'ok' ? '<b class="fit-ok">✓</b>'
        : f.status === 'maybe' ? '<b class="fit-maybe">~</b>' : '<b class="fit-no">·</b>';
      return '<td>' + (f.status === 'no' ? t : '<button class="fit-cell" data-ck="' + esc(it.name) + '" data-eng="' + f.id + '">' + t + '</button>') + '</td>';
    }).join('');
    const badge = mt.vendor === 'third' ? '<span class="pill third">第三方</span>' : '<span class="pill">官方</span>';
    rows += '<tr><td class="mono" title="' + esc(it.rel || it.name) + '">' + esc(it.name.replace(/\.safetensors$/i, ''))
      + ' <span class="hint">' + mt.quant + ' · ' + fmtBytes(it.size) + '</span> ' + badge + '</td>' + cells + '</tr>';
  }
  return '<div class="panel compat"><h3>权重 × 加速方案 <span class="hint">✓ 已实测 · ~ 结构兼容未实测 · · 不适用</span></h3>'
    + '<table class="ctab"><thead><tr><th>权重</th>' + heads + '</tr></thead><tbody>' + rows + '</tbody></table>'
    + '<div class="hint">点任意 ✓/~ 格子即切到该组合。tela 没有强制白名单：引擎按文件内 metadata 识别架构与量化，同构的第三方权重同样能加载。</div></div>';
}

function wireCompat() {
  for (const b of document.querySelectorAll('.fit-cell')) {
    b.onclick = () => {
      const sel = $('checkpoint');
      if (sel) { sel.value = b.dataset.ck; renderCkptFit(); }
      applyEngine(b.dataset.eng);
      switchView('render');
      toast('已切到 ' + b.dataset.eng + ' + ' + b.dataset.ck.replace(/\.safetensors$/i, ''));
    };
  }
}

function renderVersions(list) {
  const box = $('versions');
  if (!list.length) { box.innerHTML = '<div class="hint">未发现已安装版本</div>'; return; }
  box.innerHTML = list.map((v) => {
    const meta = v.meta || {};
    return '<div class="vrow"><span>' + esc(v.name) + '</span>'
      + (v.current ? '<span class="cur">● 当前</span>' : '')
      + '<span class="meta">' + esc(meta.cuda || '') + '</span></div>';
  }).join('');
}

function hasFiles(e) {
  try { return !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf('Files') >= 0); }
  catch (_) { return false; }
}
function showDropOverlay(on) {
  const dz = document.getElementById('dropzone');
  if (dz) dz.classList.toggle('hidden', !on);
  document.body.classList.toggle('dragging-file', on);
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ------------------------------------------------------------------ mode
function setMode(mode) {
  S.mode = mode;
  for (const b of $('modes').children) b.classList.toggle('on', b.dataset.mode === mode);
  const isImage = mode === 'still' || mode === 'r2i';
  // resolution tiers
  const tier = $('tier');
  const prev = tier.value;
  tier.innerHTML = '';
  for (const [v, label] of (isImage ? IMAGE_TIERS : VIDEO_TIERS)) {
    const o = document.createElement('option');
    o.value = v;
    o.dataset.base = label;
    o.textContent = label;
    tier.appendChild(o);
  }
  tier.value = [...tier.options].some((o) => o.value === prev) ? prev : (isImage ? '2' : '0.92');
  labelTiers();
  if (isImage && !S.ratio) S.ratio = '1:1';
  renderRatios();
  toggleCustomSize();
  // seconds & steps
  const sec = $('seconds');
  sec.value = isImage ? '' : (mode === 'refv2v' ? 5 : 3);
  sec.disabled = isImage;
  const secWrap = sec.closest('.field');
  if (secWrap) secWrap.classList.toggle('off', isImage);
  // stills have no step-distilling LoRA; the INT4 image base wants the full 20.
  $('steps').value = isImage ? 20 : 8;
  // audio only for video
  $('audio').disabled = isImage;
  // refs kind visibility
  pickDefaultCheckpoint();
  syncModeFields();
  syncSampler();
  syncAudio();
  updateSecondsHint();
  updateSizeHint();
  ensureTurboLora();
  renderEngines();
  updateCmdPreview();
}

// ------------------------------------------------- mode-aware field visibility
const DISTILLED = /turbo|8step|4step|6step|lcm|lightx2v|distill|dmd|hyper/i;

// The INT4 base is trained for 20+ steps; anything near 8 steps only works with a
// distilled LoRA on top. Selecting the canonical one for the current mode is the
// difference between "usable" and "wasted render", so do it without asking and
// shout when the file is missing.
const TURBO_LORAS = {
  ref: ['minimax_h3_ref2v_turbo_8step_v1.1_768p_comfyui_bf16', 'minimax_h3_ref2v_turbo_8step_v1.0_768p_comfyui_bf16', 'minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16'],
  fl2v: ['minimax_h3_fl2v_turbo_8step_v1.1_768p_comfyui_bf16', 'minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16'],
};

function turboKeyFor(mode) {
  const ck = ($('checkpoint') && $('checkpoint').value) || '';
  if (/image/i.test(ck)) return null;
  if (/ref2va|ref2v|r2v/i.test(ck)) return 'ref';
  if (/fl2va|fl2v/i.test(ck)) return 'fl2v';
  if (/^(t2v|i2v)$/.test(mode)) return 'fl2v';
  if (/^(ref2va|refv2v|r2i)$/.test(mode)) return 'ref';
  return null;
}

function findTurboLora(mode) {
  const key = turboKeyFor(mode);
  if (!key) return null;
  const list = (S.models && S.models.loras) || [];
  for (const want of TURBO_LORAS[key]) {
    const hit = list.find((x) => x.name === want + '.safetensors') || list.find((x) => x.name === want);
    if (hit) return hit.name;
  }
  return null;
}

// Called after the catalogue arrives and whenever the mode changes.
function isTurboName(n) {
  return /(ref2v|fl2v|h3).*turbo|turbo.*(ref2v|fl2v)|pika_h3_flex|pi_h3_1_5/i.test(String(n || ''));
}

// ------------------------------------------------------------- engine presets
// Every accelerator needs its own base + sampler + step count + sigma schedule;
// pairing them by hand is exactly where quality silently collapses. These
// buttons pin the full combination and leave only style LoRAs to the user.
const KNOTS_8 = '1.0,0.976744,0.947368,0.909091,0.857143,0.782609,0.666667,0.461538,0.0';
const KNOTS_PIKA = '1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0';

const ENGINES = [
  {
    id: 'pih3-4', label: '极速 4 步', short: '4 步', tag: 'pi-H3',
    note: 'pi-H3 DWD 无解码器路线，需要 19.5 GB 的 INT8 底座；只支持文生视频/图生视频，参考图模式用别的方案',
    modes: ['t2v', 'i2v'],
    ckpt: 'minimax_h3_fl2va_pruned_int8_convrot.safetensors',
    quant: 'int8', sampler: 'piflow', steps: 4, shift: '12/3', knots: '',
    dwd: 'pi_h3_1_5_4step_dwd_adapter_int8_convrot.safetensors', lora: null,
  },
  {
    id: 'pika-6', label: '快速 6 步', short: '6 步', tag: 'Pika',
    note: 'Pika H3 Flex + lcm，官方参考模式配方，比 8 步快约 20%',
    modes: ['ref2va'],
    ckpt: 'minimax-h3-ref2va-int4.safetensors',
    quant: 'w4a8', sampler: 'lcm', steps: 6, shift: '12/3', knots: KNOTS_PIKA,
    dwd: '', lora: 'pika_h3_flex_ref2va_comfy_bf16.safetensors',
  },
  {
    id: 'lx2v-8', label: '标准 8 步', short: '8 步', tag: 'LightX2V',
    note: 'LightX2V 蒸馏 LoRA + euler + 官方 8 步日程，最通用的组合',
    modes: ['t2v', 'i2v', 'ref2va', 'refv2v'],
    ckptBy: (m) => (/ref2v|ref2va|refv2v/i.test(m) ? 'minimax-h3-ref2va-int4.safetensors' : 'minimax-h3-fl2va-int4.safetensors'),
    quant: 'w4a8', sampler: 'euler', steps: 8, shift: '6/3', knots: KNOTS_8, dwd: '',
    loraBy: (m) => (/ref2v|ref2va|refv2v/i.test(m)
      ? 'minimax_h3_ref2v_turbo_8step_v1.1_768p_comfyui_bf16.safetensors'
      : 'minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors'),
  },
  {
    id: 'still-20', label: '静帧 20 步', short: '20 步', tag: 'Image',
    note: '图像底座没有蒸馏 LoRA，跑满 20 步细节才立得住',
    modes: ['still'],
    ckpt: 'minimax-h3-image-int4.safetensors',
    quant: 'w4a8', sampler: 'euler', steps: 20, shift: '12/3', knots: '',
    dwd: '', lora: null,
  },
  {
    id: 'orig-20', label: '原版 20 步', short: '原版', tag: '无 LoRA',
    note: '不挂任何蒸馏 LoRA，跑满 20 步原步数；最慢、细节最足，沿用当前选中的权重',
    modes: ['t2v', 'i2v', 'ref2va', 'refv2v'],
    keepCkpt: true,
    quant: 'w4a8', sampler: 'euler', steps: 20, shift: '12/3', knots: '',
    dwd: '', lora: null,
  },
];

function engineCkpt(e) { return e.ckptBy ? e.ckptBy(S.mode) : e.ckpt; }
function engineLora(e) { return e.loraBy ? e.loraBy(S.mode) : e.lora; }
function modelsHas(slot, name) {
  return !!(((S.models || {})[slot]) || []).find((x) => x.name === name);
}

// 权重画像：家族 / 量化 / 来源。tela 没有"白名单"，引擎按文件内 metadata 分类
// （doctor 里的 [h3] [INT4] [image+video+audio] 就是分类结果），所以同构的第三方
// 权重也能加载；这里只是把已知结论整理成可读的表格。
function ckptMeta(name) {
  const n = String(name || '').toLowerCase();
  const family = /image/.test(n) ? 'image' : /ref2/.test(n) ? 'ref2va' : /fl2/.test(n) ? 'fl2va' : 'other';
  const quant = /nvfp4/.test(n) ? 'NVFP4'
    : /int8/.test(n) ? 'INT8'
    : /int4/.test(n) ? 'INT4'
    : /fp8/.test(n) ? 'FP8'
    : /bf16|fp16/.test(n) ? 'BF16' : '—';
  const third = /singularity|pruned_v|community|merge|mix/i.test(n);
  const vendor = third || !/^(minimax[-_]h3)/i.test(n) ? 'third' : 'tela';
  return { family, quant, vendor };
}

// 已知结论：'ok' 已实测 / 'maybe' 结构兼容但没实测 / 'no' 不适用
const FIT = [
  { id: 'pih3-4', label: '极速 4 步', test: (m) => (m.family === 'fl2va' ? (m.quant === 'INT8' ? 'ok' : 'no') : 'no'), why: '只要 FL2VA + INT8 底座（pi-H3 不支持参考）' },
  { id: 'lx2v-8', label: '标准 8 步', test: (m) => (m.family === 'image' ? 'no' : (m.quant === 'INT4' ? 'ok' : 'maybe')), why: 'FL2VA/Ref2VA 都能用，INT4 是官方配方' },
  { id: 'pika-6', label: '快速 6 步', test: (m) => (m.family === 'ref2va' ? (m.quant === 'INT4' ? 'ok' : 'maybe') : 'no'), why: '只有 Ref2VA 架构有 Pika LoRA' },
  { id: 'still-20', label: '静帧 20 步', test: (m) => (m.family === 'image' ? (m.quant === 'INT4' ? 'ok' : 'maybe') : 'no'), why: '静帧要 Image 底模' },
];

function ckptPresets(name) {
  const m = ckptMeta(name);
  return FIT.map((f) => ({ id: f.id, label: f.label, status: f.test(m), why: f.why }));
}

function renderCkptFit() {
  const box = $('ckpt-fit');
  if (!box) return;
  const name = ($('checkpoint') || {}).value || '';
  if (!name) { box.textContent = ''; return; }
  const fits = ckptPresets(name).filter((f) => f.status !== 'no');
  const m = ckptMeta(name);
  if (!fits.length) { box.innerHTML = '<span class="bad">不适合当前 4 个方案</span>'; return; }
  box.innerHTML = '可跑：' + fits.map((f) => {
    const cls = f.status === 'ok' ? 'fit-ok' : 'fit-maybe';
    const mark = f.status === 'ok' ? '✓' : '~';
    return '<button class="fit-chip ' + cls + '" data-eng="' + f.id + '" title="' + esc(f.why) + '">'
      + mark + ' ' + esc(f.label) + '</button>';
  }).join(' ');
  for (const b of box.querySelectorAll('.fit-chip')) {
    b.onclick = () => { applyEngine(b.dataset.eng); toast('已切到「' + b.textContent.trim() + '」'); };
  }
}
function engineMissing(e) {
  const miss = [];
  if (!e.keepCkpt && !modelsHas('diffusion_models', engineCkpt(e))) miss.push(engineCkpt(e));
  const l = engineLora(e);
  if (l && !modelsHas('loras', l)) miss.push(l);
  if (e.dwd && !modelsHas('loras', e.dwd)) miss.push(e.dwd);
  return miss;
}
function enginesForMode() {
  return ENGINES.filter((e) => e.modes.indexOf(S.mode) >= 0);
}
function currentEngine() {
  return ENGINES.find((e) => e.id === S.engine) || null;
}

function renderEngines() {
  const box = $('engines');
  if (!box) return;
  const list = enginesForMode();
  box.innerHTML = '';
  for (const e of list) {
    const miss = engineMissing(e);
    const b = document.createElement('button');
    b.className = 'chip' + (S.engine === e.id ? ' on' : '') + (miss.length ? ' disabled' : '');
    b.dataset.engine = e.id;
    b.innerHTML = '<b>' + esc(e.short || e.label) + '</b>';
    b.setAttribute('aria-label', e.label + ' · ' + e.tag);
    b.title = miss.length ? '缺少文件：' + miss.join('、') : e.note;
    if (!miss.length) b.onclick = () => applyEngine(e.id);
    box.appendChild(b);
  }
  const cur = currentEngine();
  const noteEl = $('engNote');
  if (noteEl) {
    const miss = cur ? engineMissing(cur) : [];
    if (cur && miss.length) {
      noteEl.className = 'hint warnline';
      noteEl.textContent = '缺少文件：' + miss.join('、');
    } else {
      noteEl.className = 'hint warnline hidden';
      noteEl.textContent = '';
    }
  }
}

// Pinning an engine rewrites the hidden model switches plus sampler/steps/shift/
// schedule; any previously auto-attached accelerator LoRA is swapped out, while
// style LoRAs the user added by hand stay put.
function applyEngine(id) {
  const list = enginesForMode();
  let e = list.find((x) => x.id === id);
  // Default to the universal 8-step recipe; the fastest pi-H3 path is opt-in.
  if (!e) {
    e = list.find((x) => x.id === 'lx2v-8' && !engineMissing(x).length)
      || list.find((x) => engineMissing(x).length === 0)
      || list[0];
  }
  if (!e) return;
  const ck = engineCkpt(e);
  const ckSel = $('checkpoint');
  // keepCkpt 的方案（原版 20 步）不动用户手选的底模
  if (ckSel && !e.keepCkpt && modelsHas('diffusion_models', ck)) ckSel.value = ck;
  if ($('quantDit')) $('quantDit').value = e.quant;
  if (!RESTORE_LOCK) {
    if ($('sampler')) $('sampler').value = e.sampler;
    if ($('steps')) $('steps').value = String(e.steps);
    if ($('shift')) $('shift').value = e.shift;
  }
  S.knots = e.knots || '';
  S.dwd = e.dwd || '';
  S.engine = e.id;
  const acc = engineLora(e);
  S.loras = S.loras.filter((l) => !isTurboName(l.name));
  if (acc && modelsHas('loras', acc)) S.loras.unshift({ name: acc, strength: 1, how: 'branch' });
  S.loraAuto = acc || null;
  if ($('samplerHint')) {
    const t = '加速方案固定：' + e.tag + ' · ' + e.steps + ' 步 · ' + e.sampler;
    $('samplerHint').textContent = t;
    $('samplerHint').title = t;
  }
  renderEngines();
  renderLoraChips();
  if (typeof renderRecipeSummary === 'function') renderRecipeSummary();
  renderLoraWarn();
  syncModeFields();
  updateCmdPreview();
}


function turboSteps(name) {
  // 从文件名里读步数：..._6step_... / ...-8step-... / 20步
  const n = String(name || '');
  const m = n.match(/(\d{1,2})\s*step/i) || n.match(/(\d{1,2})\s*步/);
  if (m) return Math.max(1, Math.min(60, Number(m[1])));
  if (/distill|turbo|lightning/i.test(n)) return 8;
  return 0;   // 0 = 这不是蒸馏 LoRA，别去改进度
}

// With presets the accelerator is pinned by the engine choice, so "ensure" just
// re-applies it when the catalogue arrives or when the mode changed underneath.
function ensureTurboLora() {
  // Before the catalogue lands every preset looks "missing"; wait for it so the
  // boot-time call cannot pin the wrong engine.
  if (!S.models) { renderLoraWarn(); return; }
  const list = enginesForMode();
  if (!list.length) { renderLoraWarn(); return; }
  // 正在恢复草稿：草稿里的步数/采样器是用户当时的选择，此时不要拿方案去覆盖
  // 它；只把方案标记清空，等下一次改模式/加 LoRA 再重新钉住。
  if (RESTORE_LOCK) { S.engine = ''; renderEngines(); renderLoraWarn(); return; }
  const keep = list.find((e) => e.id === S.engine && !engineMissing(e).length) ? S.engine : '';
  applyEngine(keep);
}

function renderLoraWarn() {
  if (RESTORE_LOCK) return;   // restoring a draft: the user already chose these numbers

  const el = $('loraWarn');
  if (!el) return;
  const msgs = [];
  const e = currentEngine();
  if (e) {
    const miss = engineMissing(e);
    if (miss.length) msgs.push('当前方案缺少文件：' + miss.join('、'));
    const steps = Number($('steps').value) || 0;
    if (!miss.length && steps && steps !== e.steps) {
      msgs.push('方案是 ' + e.steps + ' 步，当前填了 ' + steps + ' 步；不确定就点回「' + e.label + '」');
    }
    const attach = S.loras.filter((l) => isTurboName(l.name));
    const want = engineLora(e);
    if (attach.length && want && !attach.some((l) => l.name === want)) {
      msgs.push('挂的加速 LoRA 不是本方案的（' + attach.map((l) => l.name.replace(/\.safetensors$/i, '')).join('、') + '），点一下方案按钮就好');
    }
  }
  el.textContent = msgs.join('；');
  el.classList.toggle('hidden', !msgs.length);
  el.classList.toggle('warnstrong', msgs.length > 0);
}
function hasDistilledLora() {
  return S.loras.some((l) => DISTILLED.test(String(l.name || l.path || '')));
}

// Video checkpoints in this build are CFG-distilled, so guidance is pinned to 1 and a
// negative prompt would do nothing; the same holds for any distilled LoRA on stills.
function mustCfg1() {
  return !isImageMode() || hasDistilledLora();
}

const REF_HINT = {
  t2v: '这个模式不需要参考素材',
  i2v: '首帧：决定画面起点的图片',
  ref2va: '参考图 / 视频 / 音频：人物、场景、音色',
  refv2v: '参考视频：动作与镜头',
  still: '这个模式不需要参考素材',
  still: '可加参考图：按它改写画面',
};

function syncModeFields() {
  if (typeof syncPolishButton === 'function') syncPolishButton();
  const img = isImageMode();
  const lock = mustCfg1();
  const cfgRow = $('row-cfg');
  const negWrap = $('neg-wrap');
  const audioRow = $('row-audio');
  const refsWrap = $('refs-wrap');
  if (lock) {
    $('cfg').value = '1';
    if (cfgRow) cfgRow.classList.add('off');
    if (negWrap) negWrap.classList.add('off');
  } else {
    if (cfgRow) cfgRow.classList.remove('off');
    if (negWrap) negWrap.classList.remove('off');
  }
  const cfgHint = $('cfgHint');
  if (cfgHint) cfgHint.textContent = lock ? '固定 1（蒸馏权重）' : '> 1 才启用负向提示词';
  if (audioRow) audioRow.classList.toggle('off', img);

  const wantsRefs = S.mode !== 't2v';
  if (refsWrap) refsWrap.classList.toggle('off', !wantsRefs);
  const label = $('refsLabel');
  if (label) label.textContent = REF_HINT[S.mode] || '参考素材';
  if (wantsRefs) {
    const wantKind = S.mode === 'i2v' ? 'first' : 'ref';
    if ($('refKind').value !== wantKind) $('refKind').value = wantKind;
  }
  // keep S.refs in sync with what the mode actually accepts
  if (!wantsRefs && S.refs.length) { S.refs = []; }
  renderRefChips();
  const numSec = $('num-seconds');
  if (numSec) numSec.classList.toggle('off', img);
  const badge = $('adv-badge');
  if (badge) badge.classList.toggle('hidden', lock);
  if (typeof renderRecipeSummary === 'function') renderRecipeSummary();
  const dz = $('dropzoneHint');
  if (dz) dz.textContent = wantsRefs ? '松开即作为「' + REF_LABEL[$('refKind').value] + '」加入' : '当前模式不需要参考素材';
  updateCmdPreview();
}

// ------------------------------------------------- 采样器 / 音频 的最优默认
const AUDIO_EXT = /\.(wav|mp3|m4a|aac|flac|ogg|opus)$/i;

function refKindOfMedia(r) {
  if (r && r.media) return r.media;
  const p2 = (r && (r.path || r.name)) || '';
  if (AUDIO_EXT.test(p2)) return 'audio';
  if (/\.(png|jpe?g|webp|bmp|gif|tiff?)$/i.test(p2)) return 'image';
  return 'video';
}

function samplerChoice() {
  const ck = String($('checkpoint').value || '').toLowerCase();
  const loras = S.loras.map((l) => String(l.name || l.path || '').toLowerCase()).join(' ');
  if (/pi[_-]?h3/.test(ck)) return { v: 'piflow', why: 'pi-H3 蒸馏权重，官方搭配 piflow' };
  if (/pika/.test(loras)) return { v: 'lcm', why: 'Pika 6 步蒸馏 LoRA，官方搭配 lcm' };
  if (/turbo|8step|4step|lightx2v|distill|dmd|hyper/.test(loras)) return { v: 'euler', why: 'LightX2V / Turbo 少步蒸馏，官方搭配 euler' };
  if (Number($('steps').value || 0) >= 20) return { v: 'euler', why: '基础 H3 多步采样，官方搭配 euler' };
  return { v: 'euler', why: '默认 euler；当前步数偏低且没有蒸馏 LoRA，建议把步数加到 20 以上' };
}

function syncSampler() {
  const rec = samplerChoice();
  const sel = $('sampler');
  if (!sel) return;
  if (!S.samplerTouched && sel.value !== rec.v) sel.value = rec.v;
  const hint = $('samplerHint');
  if (hint) {
    hint.textContent = S.samplerTouched
      ? '手动选择 · 推荐 ' + rec.v + '（' + rec.why + '）'
      : rec.v + '（' + rec.why + '）';
    hint.title = hint.textContent;
  }
}

function audioChoice() {
  if (isImageMode()) return { v: 'none', why: '静帧不需要声轨' };
  const src = S.refs.filter((r) => r.kind === 'ref' && refKindOfMedia(r) !== 'image');
  if (src.length === 1) return { v: 'forced', why: '只有一段参考视频/音频，沿用它的声轨最自然' };
  if (src.length > 1) return { v: 'generate', why: '多段参考时引擎不允许沿用，改成生成新声轨' };
  return { v: 'generate', why: '没有参考音轨，按提示词生成对白与音效' };
}

function syncAudio() {
  const rec = audioChoice();
  const sel = $('audio');
  if (!sel) return;
  // 音频完全自动：静帧静音、有单段参考音轨就沿用、否则按提示词生成
  S.audioTouched = false;
  if (sel.value !== rec.v) sel.value = rec.v;
  sel.disabled = isImageMode();
  const hint = $('audioHint');
  if (hint) {
    hint.textContent = rec.v + '（' + rec.why + '）';
    hint.title = hint.textContent;
  }
}

function renderRatios() {
  const box = $('ratios');
  if (!box) return;
  const isImage = S.mode === 'still' || S.mode === 'r2i';
  if (!S.ratio) S.ratio = isImage ? '1:1' : '16:9';
  box.innerHTML = RATIOS.map(([label]) => '<button class="ratio' + (S.ratio === label ? ' on' : '')
    + '" data-ratio="' + label + '">' + label + '</button>').join('');
  for (const b of box.querySelectorAll('button')) {
    b.onclick = () => {
      S.ratio = b.dataset.ratio;
      renderRatios();
      labelTiers();
      updateSizeHint();
      updateCmdPreview();
    };
  }
}

function currentRatio() {
  const hit = RATIOS.find(([label]) => label === S.ratio) || RATIOS[0];
  return [hit[1], hit[2]];
}

function currentTier() {
  const isImage = S.mode === 'still' || S.mode === 'r2i';
  const v = $('tier').value;
  if (v === 'custom') return null;
  return Number(v) || (isImage ? 2 : 0.92);
}

function currentSize() {
  const tier = currentTier();
  if (tier == null) {
    const w = snap32($('width') && $('width').value);
    const h = snap32($('height') && $('height').value);
    return { w, h, mp: (w * h) / 1e6 };
  }
  const [rw, rh] = currentRatio();
  return sizeFor(rw, rh, tier);
}

function toggleCustomSize() {
  const isCustom = $('tier').value === 'custom';
  let wrap = $('customSizeWrap');
  if (!isCustom) { if (wrap) wrap.classList.add('hidden'); updateSizeHint(); return; }
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'customSizeWrap';
    wrap.className = 'inline';
    wrap.innerHTML = '<input id="width" type="number" placeholder="宽" style="width:86px">'
      + '<span class="hint">×</span><input id="height" type="number" placeholder="高" style="width:86px">'
      + '<span class="hint">离开自动按 32 对齐</span>';
    $('tier').parentElement.appendChild(wrap);
    const w = $('width'), h = $('height');
    if (!w.value) w.value = 1280;
    if (!h.value) h.value = 720;
    for (const el of [w, h]) {
      el.onchange = () => { el.value = snap32(el.value); updateSizeHint(); updateCmdPreview(); };
      el.onblur = el.onchange;
    }
  }
  wrap.classList.remove('hidden');
  updateSizeHint();
}

// The step's real pixel size belongs inside the dropdown, not on a second line
// under it: "标准 · 0.92 MP" becomes "标准 · 1280×736".
function labelTiers() {
  const tier = $('tier');
  if (!tier) return;
  const [rw, rh] = currentRatio();
  for (const o of tier.options) {
    const base = o.dataset.base || o.textContent;
    if (o.value === 'custom') { o.textContent = base; continue; }
    const mp = Number(o.value);
    if (!mp) { o.textContent = base; continue; }
    const sz = sizeFor(rw, rh, mp);
    const short = base.replace(/\s*推荐$/, '').replace(/\s*原生$/, '').replace(/\s*·\s*[\d.]+\s*MP\s*$/i, '');
    o.textContent = short + ' · ' + sz.w + '×' + sz.h;
  }
}

function updateSizeHint() {
  const hint = $('sizeHint');
  if (!hint) return;
  hint.classList.add('hidden');
  const s = currentSize();
  const [rw, rh] = currentRatio();
  const g = (a, b) => (a % b === 0 ? '' : '');
  hint.textContent = '→ ' + s.w + '×' + s.h + ' · ' + s.mp.toFixed(2) + ' MP · ' + rw + ':' + rh;
}

// The recipe bar collapses the read-only knobs into one line: "8 步 · euler · shift 6/3 · 标准 8 步".
function renderRecipeSummary() {
  const el = $('recipe-sum');
  if (!el) return;
  const img = isImageMode();
  const parts = [];
  const steps = Number(($('steps') || {}).value || 0);
  if (steps) parts.push(steps + ' 步');
  const sp = ($('sampler') || {}).value;
  if (sp) parts.push(sp);
  const sh = (($('shift') || {}).value || '').trim();
  if (sh) parts.push('shift ' + sh);
  const e = currentEngine();
  // 没有任何方案时（例如刚从草稿恢复、步数是被手改过的）明确写「自定义」，
  // 免得出现「8 步 · euler · 极速 4 步」这种自相矛盾的一行。
  parts.push(e ? e.short || e.label : '自定义');
  if (!img) {
    const a = $('audio');
    if (a) parts.push(a.options[a.selectedIndex].text);
  }
  el.textContent = parts.join(' · ') || '—';
}

function wireRecipe() {
  const btn = $('recipe-toggle');
  const body = $('recipe-body');
  if (btn && body) {
    // start collapsed unless the user expanded it before
    const open = localStorage.getItem('tela.recipe.open') === '1';
    body.classList.toggle('hidden', !open);
    btn.classList.toggle('open', open);
    btn.onclick = () => {
      const next = body.classList.toggle('hidden');
      btn.classList.toggle('open', !next);
      localStorage.setItem('tela.recipe.open', next ? '0' : '1');
    };
  }
  for (const id of ['steps', 'sampler', 'shift', 'audio', 'seconds', 'cfg']) {
    const el = $(id);
    if (!el) continue;
    el.addEventListener('input', renderRecipeSummary);
    el.addEventListener('change', renderRecipeSummary);
  }
  renderRecipeSummary();
}

function updateSecondsHint() {
  const isImage = S.mode === 'still' || S.mode === 'r2i';
  const hint = $('secHint');
  const ph = $('prompt-hint');
  const foot = $('prompt-foot');
  if (isImage) {
    if (hint) hint.textContent = '';
    if (ph) ph.textContent = '描述画面内容与风格';
    const st = Number(($('steps') || {}).value || 0);
    if (foot) foot.textContent = '单帧' + (st ? ' · ' + st + ' 步' : '');
    return;
  }
  const sec = Number($('seconds').value || 0);
  const f = snapFrames(Math.round(24 * sec));
  const real = f / 24;
  if (hint) {
    // only surface the extra line when the 17k+5 snapping actually changed the length
    hint.textContent = Math.abs(real - sec) > 0.25
      ? '= ' + f + ' 帧 · ' + real.toFixed(2) + ' 秒（引擎按 17k+5 帧对齐）'
      : '';
  }
  if (ph) {
    ph.textContent = '描述主体、动作、镜头、光线、风格 · 约 ' + real.toFixed(1) + ' 秒 / ' + f + ' 帧';
  }
  if (foot) foot.textContent = '约 ' + real.toFixed(1) + ' 秒 · ' + f + ' 帧 · ' + (Number(($('steps') || {}).value || 0) || 0) + ' 步';
}

// ------------------------------------------------------------------ chips
function renderLoraChips() {
  const box = $('loraChips');
  box.innerHTML = S.loras.map((l, i) => {
    const how = l.how || 'auto';
    return '<span class="chip"><span class="t">LoRA</span><span class="n">' + esc(l.name.replace(/\.safetensors$/i, ''))
      + '</span><span class="t">' + how + ' ' + l.strength + '</span>'
      + '<button data-i="' + i + '" title="移除">×</button></span>';
  }).join('');
  for (const b of box.querySelectorAll('button')) {
    b.onclick = () => { S.loras.splice(Number(b.dataset.i), 1); renderLoraChips(); syncModeFields(); syncSampler(); syncAudio(); updateCmdPreview(); };
  }
}

const REF_LABEL = { ref: '参考', first: '首帧', last: '尾帧', canvas: '画布', mask: '遮罩' };

// 每个模式需要几个槽位：单槽的会替换，多槽的会追加
const SLOT_DEFS = {
  i2v: [
    { kind: 'first', label: '首帧', note: '必填 · 画面从这里开始', accept: 'image/*' },
    { kind: 'last', label: '尾帧', note: '可选 · 画面结束在这里', accept: 'image/*' },
  ],
  ref2va: [{ kind: 'ref', label: '参考素材', note: '图 / 视频 / 音频', accept: 'image/*,video/*,audio/*', multi: true }],
  refv2v: [{ kind: 'ref', label: '参考视频', note: '动作与镜头', accept: 'video/*' }],
  still: [{ kind: 'ref', label: '参考图', note: '可选 · 构图与主体', accept: 'image/*', multi: true }],
};

function slotDefs() { return SLOT_DEFS[S.mode] || []; }
function refUrl(r) { return r.rel ? '/api/file?p=' + encodeURIComponent(r.rel) : ''; }
function isVidName(n) { return /\.(mp4|webm|mov|mkv)$/i.test(n || ''); }
function isAudName(n) { return /\.(mp3|wav|m4a|aac|flac|ogg|opus)$/i.test(n || ''); }

function makeSlot(def, ref) {
  const el = document.createElement('div');
  el.className = 'slot' + (ref ? ' filled' : '');
  const url = ref ? refUrl(ref) : '';
  const vid = ref && isVidName(ref.name);
  const aud = ref && isAudName(ref.name);
  let body;
  if (!ref) {
    body = '<div class="slot-icon">＋</div><div class="slot-note">' + esc(def.note || '点击选择或拖入') + '</div>';
  } else if (url && !aud) {
    body = vid
      ? '<video class="slot-media" src="' + url + '" muted playsinline preload="metadata"></video>'
      : '<img class="slot-media" src="' + url + '" alt="">';
    body += '<div class="slot-file" title="' + esc(ref.path) + '">' + esc(ref.name) + '</div>';
  } else {
    body = '<div class="slot-icon">' + (aud ? '♪' : vid ? '▶' : '▣') + '</div>'
      + '<div class="slot-file" title="' + esc(ref.path) + '">' + esc(ref.name) + '</div>';
  }
  el.innerHTML = '<div class="slot-head"><span class="slot-label">' + esc(def.label) + '</span>'
    + (ref ? '<button class="slot-x" title="移除">×</button>' : '') + '</div>' + body;

  el.onclick = (ev) => {
    if (ev.target.classList.contains('slot-x')) {
      ev.stopPropagation();
      S.refs = ref ? S.refs.filter((r) => !(r.kind === ref.kind && r.path === ref.path && r.name === ref.name)) : S.refs;
      renderRefChips(); syncAudio(); updateCmdPreview();
      return;
    }
    pickFile(def);
  };
  el.addEventListener('dragover', (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault(); ev.stopPropagation();
    ev.dataTransfer.dropEffect = 'copy';
    el.classList.add('over');
  });
  el.addEventListener('dragleave', () => el.classList.remove('over'));
  el.addEventListener('drop', async (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault(); ev.stopPropagation();
    el.classList.remove('over');
    showDropOverlay(false);
    await uploadFiles(ev.dataTransfer.files, def.kind);
  });
  return el;
}

function renderRefChips() {
  const box = $('slots');
  if (!box) return;
  box.innerHTML = '';
  const defs = slotDefs();
  for (const def of defs) {
    const mine = S.refs.filter((r) => r.kind === def.kind);
    if (def.multi) {
      for (const r of mine) box.appendChild(makeSlot(def, r));
      if (!mine.length || true) box.appendChild(makeSlot(def, null));
    } else {
      box.appendChild(makeSlot(def, mine[0] || null));
    }
  }
}

let pickDef = null;
function pickFile(def) {
  const inp = $('fileInput');
  inp.accept = def.accept || '';
  inp.dataset.kind = def.kind;
  inp.value = '';
  pickDef = def;
  inp.click();
}

async function uploadFiles(files, kind) {
  for (const f of files) {
    try {
      const r = await fetch('/api/upload?name=' + encodeURIComponent(f.name), { method: 'POST', body: f });
      const j = await r.json();
      if (j.error) throw new Error(j.error);
      addRef(kind, j.path, j.rel);
    } catch (e) { toast('上传失败：' + e.message, true); }
  }
}

function addRef(kind, path, rel) {
  const name = path.split(/[\\/]/).pop();
  if (kind === 'first' || kind === 'last' || kind === 'canvas' || kind === 'mask') {
    S.refs = S.refs.filter((r) => r.kind !== kind);
  }
  S.refs.push({ kind, path, name, rel: rel || '' });
  renderRefChips();
  syncAudio();
  updateCmdPreview();
}

function isImageMode() { return S.mode === 'still' || S.mode === 'r2i'; }

// ------------------------------------------------------------------ form -> payload
function formPayload() {
  const s = currentSize();
  const payload = {
    mode: S.mode,
    checkpoint: $('checkpoint').value,
    quantDit: $('quantDit').value,
    prompt: $('prompt').value,
    negative: $('negative').value,
    width: s.w,
    height: s.h,
    seconds: isImageMode() ? null : Number($('seconds').value || 0),
    steps: $('steps').value,
    seed: $('seed').value,
    sampler: $('sampler').value,
    cfg: $('cfg').value,
    shift: $('shift').value,
    knots: S.knots || '',
    dwd: S.dwd || '',
    audio: $('audio').value,
    loras: S.loras,
    refs: S.refs.filter((r) => r.kind === 'ref'),
    firstFrame: (S.refs.find((r) => r.kind === 'first') || {}).path || '',
    lastFrame: (S.refs.find((r) => r.kind === 'last') || {}).path || '',
    canvas: (S.refs.find((r) => r.kind === 'canvas') || {}).path || '',
    mask: (S.refs.find((r) => r.kind === 'mask') || {}).path || '',
    vram: $('vram').value,
    gpuLimit: $('gpuLimit').value,
    cudaGraph: $('cudaGraph').value,
    crf: $('crf').value,
    pixFmt: $('pixFmt').value,
    qkvChunk: $('qkvChunk').value,
    windowFrames: $('windowFrames').value,
    windowOverlap: $('windowOverlap').value,
    windowBlend: $('windowBlend').value,
    refTokens: $('refTokens').value,
    preview: $('preview').value === 'on',
    outName: $('outName').value,
  };
  return payload;
}

let previewTimer = null;
function updateCmdPreview() {
  // the command preview block is gone from the UI; keep the hook so existing
  // call sites stay valid and cheap.
  clearTimeout(previewTimer);
}
function quote(a) {
  return /[\s"]/.test(a) ? '"' + a.replace(/"/g, '\\"') + '"' : a;
}

// ------------------------------------------------------------------ job
// Phases as one proportional bar: each number lives inside its own segment, so a
// second row of chips repeating them is not needed.
function renderJobMeta(job, running, pct) {
  const box = $('job-meta');
  if (!box) return;
  const stages = job.meta.stages || {};
  const order = [['prompt_ms', 'Prompt'], ['pack_ms', 'Pack'], ['restore_ms', 'Restore'],
                 ['sample_ms', 'Sample'], ['decode_ms', 'Decode'], ['encode_ms', 'Encode']];
  const segs = order.map(([k, label]) => ({ k, label, ms: Number(stages[k]) || 0 })).filter((x) => x.ms > 0);
  const total = segs.reduce((n, x) => n + x.ms, 0);
  let bar = '';
  if (segs.length && total > 0) {
    bar = segs.map((x) => {
      const w = Math.max(6, Math.round((x.ms / total) * 1000) / 10);
      const inside = w >= 12;
      const text = inside ? x.label + ' ' + (x.ms / 1000).toFixed(1) + 's' : '';
      return '<span class="seg s-' + x.k.replace('_ms', '') + '" style="flex:' + w + ' 1 0" title="'
        + x.label + ' ' + (x.ms / 1000).toFixed(1) + 's">' + text + '</span>';
    }).join('');
  } else {
    const unit = job.meta.unit;
    const step = job.meta.stepText || '';
    const label = unit ? (unit.done + '/' + unit.total) : (step || '');
    if (label) bar = '<span class="seg s-live" style="flex:1 1 0">' + esc(label) + '</span>';
  }
  const pctText = running ? Math.round(pct || 0) + '%' : (job.status === 'done' ? '100%' : '');
  const thin = document.querySelector('.out-panel .progress');
  if (thin) thin.style.display = bar ? 'none' : '';
  box.innerHTML = bar ? '<div class="jbar">' + bar + '</div><span class="jpct">' + pctText + '</span>' : '';
}

function applyJob(job, quiet) {
  S.job = job;
  if (!job) {
    $('job-stage').textContent = '空闲';
    $('job-bar').style.width = '0%';
    $('job-elapsed').textContent = '';
    $('job-meta').innerHTML = '';
    $('job-step').textContent = '';
    $('job-eta').textContent = '';
    $('btn-run').disabled = false;
    $('btn-cancel').disabled = true;
    if (S.timer) { clearInterval(S.timer); S.timer = null; }
    return;
  }
  const running = job.status === 'running';
  $('btn-run').disabled = running;
  $('btn-cancel').disabled = !running;
  $('job-stage').textContent = (job.kind === 'update' ? '升级 · ' : '') + (job.meta.stage || '运行中');
  if (running) {
    if (!S.startedAt) S.startedAt = job.startedAt;
    if (!S.timer) S.timer = setInterval(tickElapsed, 250);
  } else {
    S.startedAt = 0;
    if (S.timer) { clearInterval(S.timer); S.timer = null; }
    $('job-elapsed').textContent = (job.endedAt && job.startedAt ? fmtTime(job.endedAt - job.startedAt) : '');
  }
  tickElapsed();
  const pct = job.meta.percent || 0;
  $('job-bar').style.width = (running ? Math.max(4, pct) : (job.status === 'done' ? 100 : pct)) + '%';
  $('job-step').textContent = running ? (job.meta.stepText || '') : '';
  $('job-eta').textContent = running && job.meta.etaMs > 0 ? '预计剩余 ' + fmtTime(job.meta.etaMs) : '';
  const meta = [];
  if (job.meta.unit) meta.push(job.meta.unit.done + '/' + job.meta.unit.total);
  if (job.meta.stages) {
    for (const [k, v] of Object.entries(job.meta.stages)) {
      if (!v) continue;
      meta.push(k.replace(/_ms$/, '') + ' ' + (v / 1000).toFixed(1) + 's');
    }
  }
  if (job.meta.models) {
    for (const [k, v] of Object.entries(job.meta.models)) {
      if (k === 'checkpoint' || k === 'vae' || k === 'lora') meta.push(k + ': ' + v.file);
    }
  }
  renderJobMeta(job, running, pct);
  if (!quiet && !running) {
    if (job.kind === 'update' && job.meta && job.meta.action === 'check' && job.status === 'done') {
      if (job.meta.updateAvailable) {
        toast('发现新版本 v' + (job.meta.latest || job.meta.version || '?') + '，点「立即升级」');
        const up = $('btn-do-update');
        if (up) { up.classList.add('pulse'); setTimeout(() => up.classList.remove('pulse'), 6000); }
      } else {
        toast('已是最新版本');
      }
    } else if (job.status === 'done' && job.kind === 'update') {
      toast('引擎已升级，正在重新读取版本');
      setTimeout(() => loadState().catch(() => {}), 1200);
    } else if (job.status === 'done') toast('完成 · ' + fmtTime(job.endedAt - job.startedAt));
    else if (job.status === 'cancelled') toast('已停止');
    else toast('失败：' + (job.meta.error || '退出码 ' + job.exitCode), true);
  }
}

function tickElapsed() {
  if (!S.job || !S.job.startedAt) { $('job-elapsed').textContent = ''; return; }
  const end = S.job.endedAt || Date.now();
  if (S.job.status === 'running') $('job-elapsed').textContent = fmtTime(end - S.job.startedAt);
}

async function startRender() {
  const payload = formPayload();
  if (!payload.prompt.trim()) { toast('请先写提示词', true); return; }
  if (S.mode === 'ref2va' || S.mode === 'refv2v') {
    if (!payload.refs.length) { toast('该模式至少需要一个参考文件', true); return; }
  }
  if (S.mode === 'i2v' && !payload.firstFrame) { toast('请先选一张首帧图片', true); return; }
  clearLog('log');
  S.startedAt = 0;
  try {
    const r = await api('/api/run', { method: 'POST', body: JSON.stringify(payload) });
    applyJob(r.job);
    $('result').innerHTML = '<div class="empty">生成中…</div>';
  } catch (e) { toast(e.message, true); }
}

async function cancelJob() {
  try { await api('/api/cancel', { method: 'POST', body: '{}' }); }
  catch (e) { toast(e.message, true); }
}

// ------------------------------------------------------------------ log
let logCount = 0;
function appendLog(which, line, jobId) {
  const el = $(which);
  const div = document.createElement('div');
  let cls = '';
  if (/^tela: /i.test(line)) cls = 'err';
  else if (/\[warn\]|warning|回退|fallback/i.test(line)) cls = 'warn';
  else if (/^render /i.test(line) || /^clip /i.test(line) || /完成|success/i.test(line)) cls = 'ok';
  div.className = cls;
  div.textContent = line;
  el.appendChild(div);
  while (el.childNodes.length > 4000) el.removeChild(el.firstChild);
  if ($('autoscroll').checked && which === 'log') el.scrollTop = el.scrollHeight;
  if (which === 'upd-log') el.scrollTop = el.scrollHeight;
}
function clearLog(which) { $(which).innerHTML = ''; }

// ------------------------------------------------------------------ result
// Wheel to zoom, drag to pan, double-click to reset. Shared by the right-hand
// preview and the gallery lightbox.
function attachZoom(stage, media, onPct) {
  let scale = 1, tx = 0, ty = 0, drag = null;
  const report = () => { if (onPct) onPct(Math.round(scale * 100)); };
  const apply = () => {
    media.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
    stage.classList.toggle('zoomed', scale > 1.001);
    report();
  };
  const reset = () => { scale = 1; tx = 0; ty = 0; apply(); };
  stage.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey && Math.abs(e.deltaY) < 1) return;
    e.preventDefault();
    const k = Math.exp(-e.deltaY * 0.0018);
    scale = Math.min(8, Math.max(0.25, scale * k));
    if (scale <= 1.001) { tx = 0; ty = 0; }
    apply();
  }, { passive: false });
  stage.addEventListener('pointerdown', (e) => {
    if (scale <= 1.001) return;
    drag = { x: e.clientX, y: e.clientY, tx, ty };
    stage.classList.add('grabbing');
    try { stage.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
  });
  stage.addEventListener('pointermove', (e) => {
    if (!drag) return;
    tx = drag.tx + (e.clientX - drag.x);
    ty = drag.ty + (e.clientY - drag.y);
    apply();
  });
  const stop = () => { drag = null; stage.classList.remove('grabbing'); };
  // 拖动结束后浏览器仍会在指针落点补发一次 click；记录一下位移，
  // 让灯箱的"点空白关闭"能区分"点一下"和"拖完松手"。
  let draggedAt = 0;
  const markDrag = () => {
    if (!drag) return;
    const moved = Math.hypot(drag.dx || 0, drag.dy || 0);
    if (moved > 6) draggedAt = Date.now();
  };
  stage.addEventListener('pointermove', (e) => {
    if (drag) {
      drag.dx = e.clientX - drag.x;
      drag.dy = e.clientY - drag.y;
    }
  });
  stage.addEventListener('pointerup', () => { markDrag(); stop(); });
  stage.addEventListener('pointercancel', stop);
  stage.addEventListener('dblclick', reset);
  // The rail toggle / window resize re-lays-out the stage. A transform left over
  // from a previous zoom would then render the clip larger than its box, so drop
  // the zoom whenever the stage actually changes size.
  if (typeof ResizeObserver === 'function') {
    let bw = stage.clientWidth, bh = stage.clientHeight;
    new ResizeObserver(() => {
      const w = stage.clientWidth, h = stage.clientHeight;
      if (Math.abs(w - bw) < 2 && Math.abs(h - bh) < 2) return;
      bw = w; bh = h;
      reset();
    }).observe(stage);
  }
  report();
  return {
    reset,
    scale: () => scale,
    dragged: () => Date.now() - draggedAt < 260,
    set(k) {
      scale = Math.min(8, Math.max(0.25, k));
      if (scale <= 1.001) { tx = 0; ty = 0; }
      apply();
    },
  };
}

// Detaching a <video> from the DOM does not stop it playing in Chromium: the
// element keeps decoding (and sounding) until it is collected. Always stop the
// old media explicitly before swapping in a new one, otherwise preview + the
// big-view can play the same clip on top of each other.
function stopMedia(root) {
  if (!root) return;
  for (const el of root.querySelectorAll('video,audio')) {
    try {
      el.pause();
      el.currentTime = 0;
      el.removeAttribute('src');
      el.load();
    } catch (_) {}
  }
}

// The UI never needs two clips making noise at once, and a <video> that lost its
// parent keeps playing until Chromium collects it — which is how you end up with
// two soundtracks, or with audio that outlives the window. So every swap calls
// this and only the element that is about to be used is spared.
// Elements keep playing after we drop the reference, and once detached they are
// invisible to a DOM query — so every <video>/<audio> we build is registered here
// and can always be silenced, in or out of the document.
const LIVE_MEDIA = new Set();

function stopEl(el) {
  if (!el) return;
  // the intro clip owns its own lifetime: killing it leaves a white curtain
  if (el.id === 'splashVideo' || (el.closest && el.closest('#splash'))) return;
  try {
    el.pause();
    el.currentTime = 0;
    el.removeAttribute('src');
    el.load();
  } catch (_) {}
}

function trackMedia(el) {
  if (!el) return;
  LIVE_MEDIA.add(el);
  el.addEventListener('emptied', () => LIVE_MEDIA.delete(el), { once: true });
  return el;
}

function killMedia(keep) {
  const all = Array.prototype.slice.call(document.querySelectorAll('video,audio'))
    .filter((el) => el.id !== 'splashVideo' && !(el.closest && el.closest('#splash')));
  for (const el of LIVE_MEDIA) if (all.indexOf(el) < 0) all.push(el);
  for (const el of all) {
    if (keep && (el === keep || (keep.contains && keep.contains(el)))) continue;
    stopEl(el);
    LIVE_MEDIA.delete(el);
  }
}

// Nothing should be audible once the page is hidden or torn down. Chrome happily
// keeps a closed tab's audio running while the process lingers in the tray.
for (const ev of ['pagehide', 'beforeunload', 'unload']) {
  window.addEventListener(ev, () => killMedia(null));
}
document.addEventListener('visibilitychange', () => { if (document.hidden) killMedia(null); });

function showResult(file) {
  const box = $('result');
  $('zoombadge').classList.add('hidden');
  if (!file) { stopMedia(box); box.innerHTML = '<div class="empty">还没有产物</div>'; return; }
  if (S.shownName === file.name && box.querySelector('video,audio,img')) return;
  S.shownName = file.name;
  killMedia(null);
  // The pane, the 原始像素 zoom and the download link all point at the real file:
  // serving the 360px thumb here made a 4 MP still look (and download) like a thumbnail.
  const url = '/api/file?p=' + encodeURIComponent('outputs/' + file.name);
  const kind = file.kind || (/\.(png|jpe?g|webp)$/i.test(file.name) ? 'image' : /\.(wav|mp3)$/i.test(file.name) ? 'audio' : 'video');
  let media = '';
  if (kind === 'image') media = '<img class="zoomable" src="' + url + '" alt="">';
  else if (kind === 'audio') media = '<audio controls src="' + url + '"></audio>';
  else media = '<video class="zoomable" controls playsinline preload="metadata" src="' + url + '"></video>';
  box.innerHTML = media + '<div class="actions">'
    + (kind === 'image' ? '<button class="btn mini" id="btn-1to1" title="放大到像素级细节（再点一次复位）">原始像素</button>' : '')
    + '<button class="btn mini" id="btn-zoom-result">大图</button>'
    + '<a class="btn mini" href="' + url + '" download="' + esc(file.name) + '">下载</a>'
    + '<button class="btn mini" id="btn-open-out">打开目录</button>'
    + '<button class="btn mini danger" id="btn-del-out">删除</button></div>'
    // The resolution badge stays outside .actions on purpose: that overlay fades
    // in on hover, and "how big is this really" must be readable without aiming.
    + (kind === 'image' ? '<span class="px" id="px-size" title="原图分辨率"></span>' : '');
  const mediaEl = trackMedia(box.querySelector('.zoomable, audio'));
  if (mediaEl) {
    mediaEl.draggable = false;
    mediaEl.addEventListener('dragstart', (e) => e.preventDefault());
    // Wheel zoom is for stills only. On a video it fights the timeline and the
    // frame must not change size while the clip plays, so images get the zoom
    // and the click-through, video just plays inside a fixed box.
    if (kind === 'image') {
      const zoom = attachZoom(box, mediaEl, (p) => {
        const badge = $('zoombadge');
        badge.textContent = p + '%';
        badge.classList.toggle('hidden', p === 100);
      });
      mediaEl.title = '滚轮缩放 · 点击看大图';
      mediaEl.addEventListener('click', () => {
        if (zoom.scale() <= 1.001) openLightbox(file, S.outputs);
      });
      // Show what the file really is, and let one click jump to native pixels —
      // "it looks like a thumbnail" usually means the pane is smaller than the
      // picture, not that the picture is small.
      const chip = $('px-size');
      const one = $('btn-1to1');
      const showPx = () => {
        const w = mediaEl.naturalWidth, h = mediaEl.naturalHeight;
        if (!chip || !w || !h) return;
        chip.textContent = w + '×' + h + ' · ' + (w * h / 1e6).toFixed(2) + ' MP';
        chip.title = '原图分辨率；预览区按窗口缩放，点「原始像素」看 1:1';
      };
      if (mediaEl.complete) showPx(); else mediaEl.addEventListener('load', showPx, { once: true });
      if (one) {
        one.onclick = () => {
          if (zoom.scale() > 1.001) { zoom.reset(); return; }
          const fit = mediaEl.clientWidth || 1;
          zoom.set(Math.min(4, mediaEl.naturalWidth / fit));
          one.blur();
        };
      }
    } else {
      $('zoombadge').classList.add('hidden');
      box.classList.remove('zoomed');
      mediaEl.title = '';
    }
  }
  $('btn-zoom-result').onclick = () => openLightbox(file, S.outputs);
  $('btn-open-out').onclick = () => api('/api/select-dir', { method: 'POST', body: JSON.stringify({ file: file.name }) });
  $('btn-del-out').onclick = async () => {
    if (!confirm('删除 ' + file.name + ' ?')) return;
    try { await api('/api/delete', { method: 'POST', body: JSON.stringify({ file: file.name }) }); showResult(null); loadState(); }
    catch (e) { toast(e.message, true); }
  };
}

// ------------------------------------------------------- six-section helper
// MiniMax-H3 is far more obedient when the brief carries its six official
// sections. This opens a small editor: one sentence in, structured prompt out.
// A local OpenAI-compatible model does the writing when the user configured one;
// otherwise the server lays out the same skeleton for the user to edit.
function syncPolishButton() {
  const b = $('btn-polish');
  if (!b) return;
  const still = S.mode === 'still';
  b.textContent = still ? '图像提示词' : '六段式';
  b.title = still
    ? '把一句话扩写成 MiniMax-H3-Image 的单段图像提示词'
    : '把一句话扩写成 MiniMax-H3 官方六段式';
  const row = $('pp-longtake-row');
  if (row) row.style.display = still ? 'none' : 'flex';
  syncShotNote();
  const t = $('pp-title');
  if (t) t.textContent = still ? '图像提示词助手' : '六段式提示词助手';
  const o = $('pp-out');
  if (o) {
    o.placeholder = still
      ? '粘贴 AI 返回的一段图像提示词（英文）。没有 AI？点「铺骨架」自己写。'
      : '粘贴 AI 返回的六段式内容（英文）。没有 AI？点「铺骨架」自己写。';
  }
}

function openPolish() {
  const m = $('pp-modal');
  if (!m) return;
  const llm = (S.llm || {});
  $('pp-url').value = llm.baseUrl || '';
  $('pp-model').value = llm.model || '';
  $('pp-key').value = '';
  $('pp-note').textContent = '';
  if (!$('pp-brief').value.trim()) $('pp-brief').value = $('prompt').value.trim();
  renderBriefRefs();
  syncPolishButton();
  m.classList.remove('hidden');
  $('pp-brief').focus();
}

function closePolish() { const m = $('pp-modal'); if (m) m.classList.add('hidden'); }


// MiniMax-H3-Image takes a single descriptive paragraph: no shot list, no time
// codes, no dialogue, no soundscape. Different model, different grammar.
function imageBriefPrompt() {
  const brief = $('pp-brief').value.trim() || '(one line describing the picture)';
  const ratio = S.ratio || '16:9';
  const mp = S.tier ? (S.tier + ' MP') : '';
  const refs = refItems();
  const ref = refs[0];
  const lines = [
    'You are a prompt engineer for the MiniMax-H3-Image model, a 16-megapixel text-to-image engine.',
    'Rewrite the one-line idea below as ONE prompt paragraph that can be fed to the model as-is.',
    'Write in English. Output the prompt only - no headings, no bullet points, no preamble, no explanations.',
    '',
    'Cover exactly these things, in this order, woven into flowing sentences:',
    '1. Subject: who or what, with the details that make it specific (age, build, hair, clothing, materials, colours, expression or pose).',
    '2. Setting: where it is, what is behind and around it, depth layers foreground / midground / background.',
    '3. Composition: shot size (extreme close-up to wide), camera height, framing and where the subject sits in frame.',
    '4. Light: source, direction, quality (hard or soft), time of day, and the shape of the shadows it throws.',
    '5. Lens and focus: focal length feel, depth of field, what is sharp and what falls off.',
    '6. Surface and grade: material texture (skin, fabric, metal, water), and the colour grade in plain words.',
    '',
    'Rules:',
    '1. One paragraph, 80-140 words. Present tense, declarative, no "maybe" or "could".',
    '2. No shot lists, no timecodes, no camera moves, no motion verbs that imply animation - this is a still frame.',
    '3. No dialogue tags, no sound description, no music.',
    '4. No abstract adjectives ("cinematic", "atmospheric", "beautiful"). Replace them with visible facts.',
    '5. Photographic realism by default: describe a real camera result, not a painting or an illustration, unless the idea asks for one.',
    '6. State the aspect ratio at the end as a short tag: ' + ratio + (mp ? ' (' + mp + ')' : '') + '.',
    '7. No text, captions, logos or watermarks in the image.',
  ];
  if (ref) {
    lines.push('');
    lines.push('Reference image attached: ' + ref.name + '. Keep the subject identity and the location from it, and change only what the idea asks for.');
  }
  lines.push('');
  lines.push('The idea: ' + brief);
  return lines.join('\n');
}

// The prompt an AI is asked to follow. It has to be self-contained: whoever
// pastes it into a chat window only sends this text plus their one-liner, so
// every rule the model must respect lives here.
// Which reference material the current mode is actually going to use. The
// brief has to name it, otherwise the AI writes a text-to-video prompt and the
// uploaded first frame / reference sheet never makes it into the description.
function refItems() {
  const label = { first: '首帧', last: '尾帧', refImage: '参考图', refVideo: '参考视频', refAudio: '参考音频', canvas: '画布', mask: '遮罩' };
  const order = ['first', 'last', 'refImage', 'refVideo', 'refAudio', 'canvas', 'mask'];
  const rows = (S.refs || []).map((r) => ({ kind: r.kind, label: label[r.kind] || r.kind, name: r.name || '', rel: r.rel || '' }));
  return rows.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

function renderBriefRefs() {
  const box = $('pp-refs');
  if (!box) return;
  const rows = refItems();
  if (!rows.length) {
    box.innerHTML = '<div class="pp-refs-hint">当前模式没有参考素材：这是纯文字起画面，提示词要自己把场景写完。</div>';
    return;
  }
  const chips = rows.map((r) => {
    const src = r.rel ? '/api/file?p=' + encodeURIComponent(r.rel) : '';
    const thumb = r.kind === 'refAudio'
      ? '<span class="pp-ref-ico">♪</span>'
      : (src ? '<img src="' + src + '" alt="">' : '<span class="pp-ref-ico">▢</span>');
    return '<div class="pp-ref" title="' + r.name + '">' + thumb + '<b>' + r.label + '</b><span>' + r.name + '</span></div>';
  }).join('');
  box.innerHTML = '<div class="pp-refs-head">会带进提示词的参考素材（把这些图也一起贴给 AI，它才看得见）</div><div class="pp-refs-row">' + chips + '</div>';
}

// English on purpose: the model writes better English prompts, and an English
// instruction makes the chat answer in English instead of translating the rules.
// Shot plan for the six-section prompt. A quiet memoir reads better with a few
// motivated cuts than with one flat take, so multi-shot is the default; the
// long-take switch is for the occasional held shot.
function shotPlan() {
  const secsBox = $('seconds');
  const secs = S.mode === 'still' ? 0 : (parseInt(secsBox && secsBox.value, 10) || 3);
  const longTake = !!(S.mode !== 'still' && $('pp-longtake') && $('pp-longtake').checked);
  const n = longTake ? 1 : (secs <= 2 ? 2 : secs <= 4 ? 3 : secs <= 6 ? 4 : 5);
  return { secs, longTake, n };
}

function shotLines(secs) {
  const { longTake, n } = shotPlan();
  const each = secs > 0 ? secs / n : 2;
  const fmt = (v) => (Math.round(v * 10) / 10).toFixed(1);
  if (longTake) {
    return ['[Shot 1] 0.0-' + fmt(secs || 4) + 's: ONE continuous take (no cuts, no inserts). One smooth camera move at most (slow push-in / follow / orbit); subject action runs unbroken; keep the environment detail and light direction in the same sentence.'];
  }
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = fmt(each * i);
    const b = fmt(each * (i + 1));
    const hint = n === 1 ? 'single shot'
      : i === 0 ? 'establish: shot size + environment + light direction, then the subject enters the action'
        : i === n - 1 ? 'land the beat: closer shot size, expression or gesture detail, camera settles'
          : 'develop: change shot size from the previous line, one clear subject action, camera keeps moving';
    out.push('[Shot ' + (i + 1) + '] ' + a + '-' + b + 's: ' + hint);
  }
  return out;
}

function syncShotNote() {
  const note = $('pp-shots-note');
  if (!note) return;
  const { secs, longTake, n } = shotPlan();
  note.textContent = longTake
    ? '整条片子一镜到底，不切'
    : (n + ' 个分镜 · 每个约 ' + (secs / n).toFixed(1) + ' s');
}

function aiBrief() {
  if (S.mode === 'still') return imageBriefPrompt();
  const brief = $('pp-brief').value.trim() || '(one line describing the shot)';
  const secsInput = $('seconds');
  const secs = (S.mode === 'still' ? 0 : (parseInt(secsInput && secsInput.value, 10) || 3));
  const ratio = S.ratio || '16:9';
  const modeName = {
    t2v: 'text to video', i2v: 'image to video (given first frame)',
    ref2va: 'reference image/video to video', refv2v: 'reference video to video',
    still: 'single still image',
  }[S.mode] || 'text to video';
  const refs = refItems();
  const has = (k) => refs.some((r) => r.kind === k);
  const nameOf = (k) => (refs.find((r) => r.kind === k) || {}).name || '';

  const modeRules = [];
  if (S.mode === 't2v') {
    modeRules.push('Text to video with no references at all: the first frame comes purely from the text, so describe every subject precisely enough to be drawn.');
  } else if (S.mode === 'i2v') {
    modeRules.push('Image to video: the first frame is already given (' + (nameOf('first') || 'uploaded first frame') + ').');
    modeRules.push('Do NOT re-describe that frame and do NOT change the subject look or clothing; describe only what happens after it: action, expression, camera move, light and air.');
    if (has('last')) modeRules.push('The last frame is given too (' + nameOf('last') + '): the final 0.5 s must land on that composition; use verbs that can be rendered as pixels (walks to, turns, stops).');
  } else if (S.mode === 'ref2va') {
    modeRules.push('Reference image/video to video: the reference (' + (nameOf('refImage') || nameOf('refVideo') || 'uploaded reference') + ') defines the character look, outfit, location and grade.');
    modeRules.push('Lock the reference identity item by item in retention_analysis (face shape, hair, skin tone, garment style and color, build, accessories). Never invent a new look in the body text - write motion, camera and atmosphere only.');
  } else if (S.mode === 'refv2v') {
    modeRules.push('Reference video to video: the reference (' + (nameOf('refVideo') || 'uploaded reference clip') + ') supplies the motion rhythm and camera path.');
    modeRules.push('Keep the motion structure (gait, turns, push-in speed) but re-describe the subject and location from the text; do not copy the people in the reference clip.');
  } else if (S.mode === 'still') {
    modeRules.push(has('refImage')
      ? 'Single still image with a reference (' + nameOf('refImage') + '): transform the picture as described, keep the reference composition or subject identity, do not repaint it as an unrelated scene.'
      : 'Single still image with no reference: composition, subject and light all come from the text.');
  }
  if (refs.length) modeRules.push('The user will attach the media above to the chat; look at it first and never invent a subject look that contradicts it.');

  return [
    'You are a prompt engineer for the MiniMax-H3 (Hailuo 3) generative video model. Expand the one-line idea below into a single prompt that can be fed to the model as-is.',
    '',
    'Output exactly these six sections. Each starts with the section name and a colon. No code fences, no preamble, no explanations before or after.',
    'subject_definitions:',
    '<Subject 1>: unique identity for a character, object or location (look, outfit, hair, apparent age, colors). Reuse this exact id in every later section.',
    '<Subject 2>: at most three subjects.',
    'summary:',
    'One sentence, 25 words or fewer: who, where, doing what, in what mood.',
    'retention_analysis:',
    'Bullet the things that must stay consistent across shots: look, outfit, hair, props, layout, grade. Each line must map back to a subject id.',
    'detailed_description:',
    ...shotLines(secs),
    shotPlan().longTake
      ? 'Exactly one shot line: this is a long take, so no cuts, no inserts, no second camera angle.'
      : 'The timeline must cover the whole duration contiguously. Cuts are motivated and stay inside the same scene; never repeat the same shot size in two neighbouring shots; never cut to an unrelated scene.',
    'overall_soundscape:',
    'Diegetic sound and action foley only (footsteps, rain, fabric, wind). No background music.',
    'non_diegetic_music:',
    'If a score is needed write style + BPM + mood; otherwise write none.',
    '',
    'Input mode rules (mandatory):',
    ...modeRules.map((r, i) => (i + 1) + '. ' + r),
    '',
    'Tone: unless the idea says otherwise, read it as a quiet memoir - observational, everyday detail, restrained body language, natural or overcast light. No hero framing, no whip pan, no speed ramp, no lens flare.',
    '',
    'Writing rules:',
    '1. Any spoken or sung line must be wrapped as <d>[Language] text </d> (e.g. <d>[English] Run!</d>) and the speaker id must be named in subject_definitions.',
    '2. The first frame is the starting composition - never write a fade-in or establishing pan before it. Every sentence must translate into pixels.',
    '3. Photoreal look: flat or overcast daylight, deep focus, phone front-camera texture. No golden-hour glow, no shallow bokeh, no invented freckles.',
    '4. No abstract adjectives ("cinematic", "atmospheric"). Replace them with visible facts: light source, material, color, shot size, camera movement.',
    '5. Declarative sentences only. Never use "maybe", "suggest" or "could".',
    '6. Write the prompt in English.',
    '',
    'Target: ' + modeName + ', aspect ratio ' + ratio + (secs ? ', about ' + secs + ' s at 24 fps' : ', one still frame') + '.',
    refs.length
      ? 'References: ' + refs.map((r) => ({ first: 'first frame', last: 'last frame', refImage: 'reference image', refVideo: 'reference video', refAudio: 'reference audio', canvas: 'canvas', mask: 'mask' }[r.kind] || r.kind) + ' ' + r.name).join('; ') + '.'
      : 'References: none.',
    'My idea: ' + brief,
    '',
    'Output the six sections only.'
  ].join('\n');
}
async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg);
    return true;
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    ta.remove();
    toast(ok ? okMsg : '复制失败，请手动全选复制', !ok);
    return ok;
  }
}

function copyAiBrief() {
  const text = aiBrief();
  $('pp-out').value = text;
  $('pp-copy-note').textContent = '已复制并填入下面的框（英文指令）。粘到 AI 网页跑完，再把它的回答粘回这个框，点「用这个」。';
  copyText(text, '扩写指令已复制，去网页版粘贴即可');
}

async function runPolish() {
  const brief = $('pp-brief').value.trim();
  if (!brief) { toast('先写一句你想拍的东西', true); return; }
  const btn = $('pp-run');
  btn.disabled = true;
  $('pp-note').textContent = '正在编译…';
  try {
    const plan = shotPlan();
    const payload = { brief, mode: S.mode, refs: (S.refs || []).length, shots: plan.n, longTake: plan.longTake, secs: plan.secs };
    const r = await api('/api/polish', { method: 'POST', body: payload });
    $('pp-out').value = r.text || '';
    $('pp-note').textContent = r.via === 'llm'
      ? '已用 ' + (r.model || '本地模型') + ' 改写，可以继续手改。'
      : '当前没有可用的提示词模型，已按官方六段结构铺好骨架：' + (r.warning || '');
  } catch (e) { $('pp-note').textContent = '失败：' + e.message; }
  btn.disabled = false;
}

async function saveLlm() {
  const llm = { baseUrl: $('pp-url').value.trim(), model: $('pp-model').value.trim(), apiKey: $('pp-key').value.trim() };
  try {
    const st = await api('/api/config', { method: 'POST', body: { llm } });
    S.llm = llm;
    $('pp-note').textContent = (st && st.env && st.env.found) ? '接口已保存。' : '接口已保存。';
    toast('接口已保存');
  } catch (e) { toast(e.message, true); }
}

function usePolish() {
  const text = $('pp-out').value.trim();
  if (!text) { toast('先生成一段', true); return; }
  $('prompt').value = text;
  $('prompt').dispatchEvent(new Event('input'));
  closePolish();
  toast('已写入提示词');
}

function bindPolish() {
  if (!$('btn-polish')) return;
  $('btn-polish').onclick = openPolish;
  $('pp-close').onclick = closePolish;
  $('pp-run').onclick = runPolish;
  $('pp-use').onclick = usePolish;
  $('pp-save').onclick = saveLlm;
  $('pp-copy-ai').onclick = copyAiBrief;
  const lt = $('pp-longtake');
  if (lt) lt.onchange = syncShotNote;
  const secsBox = $('seconds');
  if (secsBox) secsBox.addEventListener('input', syncShotNote);
  $('pp-paste-back').onclick = async () => {
    try {
      const t = await navigator.clipboard.readText();
      if (!t.trim()) { toast('剪贴板是空的', true); return; }
      $('pp-out').value = t.trim();
      toast('已从剪贴板读入，检查无误后点「用这个」');
    } catch (e) {
      $('pp-out').focus();
      toast('浏览器不允许读剪贴板，请手动 Ctrl+V', true);
    }
  };
  $('pp-modal').addEventListener('click', (e) => { if (e.target === $('pp-modal')) closePolish(); });
}
// ------------------------------------------------------------------ lightbox
let LB = { list: [], index: -1, zoom: null, file: null };

function openLightbox(file, list) {
  LB.list = (list && list.length ? list : S.outputs).filter((f) => f && f.name);
  LB.index = Math.max(0, LB.list.findIndex((f) => f.name === file.name));
  showLightbox();
  $('lightbox').classList.remove('hidden');
}

function showLightbox() {
  const file = LB.list[LB.index];
  if (!file) return;
  LB.file = file;
  const body = $('lb-body');
  const url = '/api/file?p=' + encodeURIComponent('outputs/' + file.name);
  stopMedia(result);
  stopMedia(body);
  body.innerHTML = '';
  let media;
  if (file.kind === 'image') { media = document.createElement('img'); }
  else if (file.kind === 'audio') { media = document.createElement('audio'); media.controls = true; }
  else { media = document.createElement('video'); media.controls = true; media.loop = true; media.preload = 'metadata'; }
  media.src = url;
  media.draggable = false;
  media.addEventListener('dragstart', (e) => e.preventDefault());
  body.appendChild(media);
  $('lb-name').textContent = file.name + '  ·  ' + fmtBytes(file.size)
    + '  ·  (' + (LB.index + 1) + '/' + LB.list.length + ')';
  $('lb-download').href = url;
  $('lb-download').setAttribute('download', file.name);
  $('lb-zoom').textContent = '100%';
  LB.zoom = attachZoom(body, media, (p) => { $('lb-zoom').textContent = p + '%'; });
}

function closeLightbox() {
  stopMedia($('lb-body'));
  $('lightbox').classList.add('hidden');
  $('lb-body').innerHTML = '';
  LB.file = null;
  LB.zoom = null;
}

function stepLightbox(delta) {
  if (!LB.list.length) return;
  LB.index = (LB.index + delta + LB.list.length) % LB.list.length;
  showLightbox();
}

function bindLightbox() {
  $('lb-close').onclick = closeLightbox;
  $('lb-prev').onclick = () => stepLightbox(-1);
  $('lb-next').onclick = () => stepLightbox(1);
  $('lb-reset').onclick = () => { if (LB.zoom) LB.zoom.reset(); };
  $('lb-reveal').onclick = () => { if (LB.file) api('/api/select-dir', { method: 'POST', body: JSON.stringify({ file: LB.file.name }) }); };
  $('lightbox').addEventListener('click', (e) => {
    if (e.target !== $('lightbox') && e.target !== $('lb-body')) return;
    // 放大后拖动松手也会落成一次 click，不能当成"点空白"关掉
    if (LB.zoom && LB.zoom.dragged && LB.zoom.dragged()) return;
    // 兜底：按下点与松手点相距较远的一律当拖动（未放大时的拖拽也覆盖）
    if (LB.down && Math.hypot(e.clientX - LB.down.x, e.clientY - LB.down.y) > 6) return;
    closeLightbox();
  });
  $('lightbox').addEventListener('pointerdown', (e) => {
    LB.down = { x: e.clientX, y: e.clientY };
  }, true);
  document.addEventListener('keydown', (e) => {
    if ($('lightbox').classList.contains('hidden')) return;
    if (e.key === 'Escape') closeLightbox();
    else if (e.key === 'ArrowLeft') stepLightbox(-1);
    else if (e.key === 'ArrowRight') stepLightbox(1);
  });
}

function thumbNode(file, big) {
  const url = '/api/thumb?w=360&p=' + encodeURIComponent('outputs/' + file.name);
  const d = document.createElement('div');
  d.className = 'thumb';
  if (file.kind === 'image') {
    d.innerHTML = '<img loading="lazy" decoding="async" src="' + url + '" alt="">';
  } else if (file.kind === 'audio') {
    d.innerHTML = '<div style="height:96px;display:flex;align-items:center;justify-content:center;font-size:26px">♪</div>';
  } else {
    // Lazy: a cached JPEG frame, never the clip itself. The clip only loads when
    // the tile is actually opened in the lightbox.
    const poster = '/api/thumb?w=360&p=' + encodeURIComponent('outputs/' + file.name);
    const ph = document.createElement('img');
    ph.loading = 'lazy';
    ph.decoding = 'async';
    ph.alt = '';
    let tries = 0;
    ph.onerror = () => {
      if (tries++ < 2) { setTimeout(() => { ph.src = poster + '&r=' + tries; }, 600); return; }
      d.classList.add('noposter');
      if (ph.parentNode) ph.remove();
    };
    ph.src = poster;
    d.appendChild(ph);
    d.insertAdjacentHTML('beforeend', '<div class="playb" aria-hidden="true">▶</div>');
  }
  d.innerHTML += '<div class="tag">' + file.kind.toUpperCase() + '</div><div class="cap" title="' + esc(file.name) + '">' + esc(file.name) + '</div>';
  d.onclick = () => {
    if (big) openLightbox(file, S.outputs.filter((f) => S.galleryFilter === 'all' || f.kind === S.galleryFilter));
    else openLightbox(file, S.outputs);
  };
  return d;
}

function renderRecent() {
  const box = $('recent');
  box.innerHTML = '';
  for (const f of S.outputs.slice(0, 24)) box.appendChild(thumbNode(f));
  if (!S.outputs.length) box.innerHTML = '<div class="hint">还没有产物</div>';
}

function renderGallery() {
  const box = $('gallery');
  const list = S.outputs.filter((f) => S.galleryFilter === 'all' || f.kind === S.galleryFilter);
  box.innerHTML = '';
  for (const f of list) box.appendChild(thumbNode(f, true));
  if (!list.length) box.innerHTML = '<div class="hint">（空）</div>';
}

// ------------------------------------------------------------------ sse
// ------------------------------------------------------------------ 监控面板
const PERF_TINT = {
  gpu: ['#6d5efc', 'rgba(109,94,252,.28)'],
  cpu: ['#0ea5e9', 'rgba(14,165,233,.26)'],
  mem: ['#f59e0b', 'rgba(245,158,11,.26)'],
  disk: ['#10b981', 'rgba(16,185,129,.26)'],
};

function applyPerf(p) {
  if (!p) return;
  S.perf = p;
  // live GPU badge in the top bar
  if (p.gpu && p.gpu.ok && $('badge-gpu')) {
    const nm = String(p.gpu.name || '').replace(/^NVIDIA\s+/i, '').replace(/^GeForce\s+/i, '').trim();
    $('badge-gpu').textContent = (nm || 'GPU') + ' · ' + Math.round(p.gpu.util || 0) + '%';
  }
  if (!$('perf-gpu-name')) return;   // 监控 view removed
  const g = p.gpu || {};
  const ok = !!g.ok;
  $('perf-gpu-name').textContent = g.name || 'GPU';
  $('ph-temp').textContent = ok ? Math.round(g.temp) : '--';
  $('ph-power').textContent = ok ? Math.round(g.power) : '--';
  $('ph-vram').textContent = ok ? (g.memUsed || 0).toFixed(1) : '--';
  $('ph-codec').textContent = ok ? (Math.round(g.enc) + '/' + Math.round(g.dec)) : '--';
  $('pv-gpu').textContent = Math.round(g.util || 0) + '%';
  $('pv-cpu').textContent = (p.cpu.pct || 0) + '%';
  $('pv-mem').textContent = (p.mem.pct || 0) + '%';
  $('pv-disk').textContent = (p.disk.pct || 0) + '%';
  $('pf-gpu').textContent = ok
    ? (g.memUsed || 0).toFixed(1) + ' / ' + Math.round(g.memTotal || 0) + ' GB 显存 · ' + Math.round(g.temp) + '°C · ' + Math.round(g.power) + ' W'
    : '未检测到 NVIDIA 显卡';
  $('pf-cpu').textContent = (p.cpu.cores || 0) + ' 线程 · ' + (p.cpu.clock || 0).toFixed(1) + ' GHz';
  $('pf-mem').textContent = (p.mem.used || 0) + ' / ' + (p.mem.total || 0) + ' GB 已用';
  $('pf-disk').textContent = (p.disk.used || 0) + ' / ' + (p.disk.total || 0) + ' GB 已用';
  if (p.hist) {
    drawSpark('gpu', p.hist.gpu, 100);
    drawSpark('cpu', p.hist.cpu, 100);
    drawSpark('mem', p.hist.mem, 100);
    drawSpark('disk', p.hist.disk, 100);
  }
}

function drawSpark(key, data, max) {
  const cv = $('pc-' + key);
  if (!cv || !Array.isArray(data)) return;
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth || 320;
  const h = cv.clientHeight || 132;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  // grid
  ctx.strokeStyle = 'rgba(16,24,40,.07)';
  ctx.lineWidth = 1;
  for (let i = 1; i <= 3; i++) {
    const gy = Math.round((h - 8) * (i / 4)) + 4;
    ctx.beginPath();
    ctx.moveTo(0, gy + 0.5);
    ctx.lineTo(w, gy + 0.5);
    ctx.stroke();
  }

  const SLOTS = 60;
  const n = Math.min(SLOTS, data.length);
  if (!n) return;
  // newest sample hugs the right edge, history grows leftwards
  const step = w / (SLOTS - 1);
  const px = (i) => w - (n - 1 - i) * step;
  const py = (v) => h - 6 - (Math.max(0, Math.min(max, v)) / max) * (h - 14);
  const [line, fill] = PERF_TINT[key] || ['#6d5efc', 'rgba(109,94,252,.25)'];

  // area
  ctx.beginPath();
  ctx.moveTo(px(0), py(data[0]));
  for (let i = 1; i < n; i++) {
    const cx = (px(i - 1) + px(i)) / 2;
    ctx.bezierCurveTo(cx, py(data[i - 1]), cx, py(data[i]), px(i), py(data[i]));
  }
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, fill);
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.lineTo(px(n - 1), h);
  ctx.lineTo(px(0), h);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  // stroke
  ctx.beginPath();
  ctx.moveTo(px(0), py(data[0]));
  for (let i = 1; i < n; i++) {
    const cx = (px(i - 1) + px(i)) / 2;
    ctx.bezierCurveTo(cx, py(data[i - 1]), cx, py(data[i]), px(i), py(data[i]));
  }
  ctx.strokeStyle = line;
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();

  // head dot
  const hx = px(n - 1);
  const hy = py(data[n - 1]);
  ctx.beginPath();
  ctx.arc(hx, hy, 6, 0, Math.PI * 2);
  ctx.fillStyle = line + '33';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(hx, hy, 3, 0, Math.PI * 2);
  ctx.fillStyle = line;
  ctx.fill();
}

function connectSSE() {
  if (S.sse) S.sse.close();
  const es = new EventSource('/api/stream');
  S.sse = es;
  es.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch (_) { return; }
    if (m.t === 'log') {
      const which = (S.job && S.job.kind === 'update') ? 'upd-log' : 'log';
      appendLog(which, m.line, m.id);
    } else if (m.t === 'state') {
      if (m.job) { const was = S.job && S.job.status; applyJob(m.job, false); }
    } else if (m.t === 'perf') {
      applyPerf(m.perf);
    } else if (m.t === 'done') {
      applyJob(m.job, false);
      if (m.job && m.job.kind === 'render') {
        loadState().then(() => {
          const out = S.outputs.find((f) => f.name === (m.job.meta.output || {}).name);
          S.shownName = null;
          if (out) showResult(out);
          else if (S.outputs.length) showResult(S.outputs[0]);
        });
      } else if (m.job && m.job.kind === 'update') {
        loadState();
      }
    }
  };
  es.onerror = () => {
    // EventSource retries on its own; only recreate if closed.
    if (es.readyState === 2) setTimeout(connectSSE, 2000);
  };
}

// ------------------------------------------------------------------ doctor
async function runDoctor() {
  $('doctor').textContent = '检测中…';
  try {
    const r = await api('/api/doctor');
    $('doctor').textContent = r.text || '(无输出)';
    const gpu = (r.text.match(/gpu\s+([^\n|]+)\|?\s*([^\n|]*)/) || []);
    if (gpu[1]) {
      const b = $('badge-gpu');
      b.textContent = gpu[1].trim().replace(/\s+/g, ' ').slice(0, 42);
      b.className = 'st warm';
    }
  } catch (e) {
    $('doctor').textContent = '检测失败：' + e.message;
  }
}

function paintSettings() {
  const mode = themeMode();
  for (const b of document.querySelectorAll('#set-theme button')) b.classList.toggle('on', b.dataset.mode === mode);
}
function paintAbout() {
  const box = $('about-kv');
  if (!box) return;
  const rows = [
    ['界面版本', (S.self && S.self.version) || '—'],
    ['引擎版本', S.version || '—'],
    ['显卡', (S.perf && S.perf.gpu && S.perf.gpu.name) || '—'],
    ['更新源', ((S.self && S.self.repo) || '未配置') + ' @ ' + ((S.self && S.self.branch) || 'main')],
  ];
  box.innerHTML = rows.map((r) => '<b>' + r[0] + '</b><span>' + esc(r[1]) + '</span>').join('');
}
function syncThemeButton() {
  const btn = $('btn-theme');
  if (!btn) return;
  const theme = document.documentElement.dataset.theme;
  btn.textContent = theme === 'dark' ? '☀' : '☾';
  btn.title = '当前 ' + (theme === 'dark' ? '深色' : '浅色') + ' · 点一下切换';
}

// Modal wiring lives here, not in bindTheme(): these nodes only exist once the
// document has parsed, and bindTheme() runs before that.
function bindSettings() {
  // settings / about
  const setModal = $('set-modal');
  const aboutModal = $('about-modal');
  const closeSet = () => setModal.classList.add('hidden');
  const closeAbout = () => aboutModal.classList.add('hidden');
  if ($('btn-settings')) $('btn-settings').onclick = async () => {
    paintSettings();
    setModal.classList.remove('hidden');
    try {
      const st = await api('/api/feedback/status');
      const el = $('set-relay-state');
      if (el) el.textContent = st.configured ? ('已配置 · ' + st.repo) : '未配置（反馈只会存成文件）';
    } catch (e) { /* leave the placeholder */ }
  };
  if ($('btn-about')) $('btn-about').onclick = () => { paintAbout(); aboutModal.classList.remove('hidden'); };
  if ($('set-close')) $('set-close').onclick = closeSet;
  if ($('about-close')) $('about-close').onclick = closeAbout;
  setModal.addEventListener('click', (e) => { if (e.target === setModal) closeSet(); });
  aboutModal.addEventListener('click', (e) => { if (e.target === aboutModal) closeAbout(); });
  for (const b of document.querySelectorAll('#set-theme button')) {
  b.onclick = () => { applyTheme(b.dataset.mode, true); paintSettings(); syncThemeButton(); };
  }
  if ($('set-outputs')) $('set-outputs').onclick = () => api('/api/reveal', { dir: 'outputs' }).catch(() => {});
  if ($('set-data')) $('set-data').onclick = () => api('/api/reveal', { dir: 'data' }).catch(() => {});
  if ($('set-relay-test')) $('set-relay-test').onclick = async () => {
    const box = $('set-relay-result');
    if (box) { box.classList.remove('hidden', 'ok', 'bad'); box.innerHTML = '<span class="mut">正在连 GitHub…</span>'; }
    let r = null;
    try { r = await api('/api/feedback/test', { method: 'POST' }); }
    catch (e) { r = { ok: false, code: 'network', message: e.message }; }
    paintFeedbackResult(box, r && r.ok ? { ok: true, issue: { repo: r.repo, number: '(通道正常)' } } : r);
    if (r && r.ok) { box.classList.add('ok'); box.innerHTML = '<b>✓ 通道正常</b><span>' + esc(r.repo) + ' 可以接收反馈</span>'; }
  };
}

// ------------------------------------------------------------------ events
function switchView(view) {
  if (view === `update`) view = `env`; // 环境与升级合并成一个标签页
  for (const x of $(`tabs`).children) x.classList.toggle(`active`, x.dataset.view === view);
  for (const v of document.querySelectorAll(`.view`)) v.classList.toggle(`active`, v.id === `view-` + view);
  if (view === `env`) { runDoctor(); selfUpdate(`check`); }
}

function wire() {
  // tabs
  for (const b of $('tabs').children) {
    b.onclick = () => {
      for (const x of $('tabs').children) x.classList.toggle('active', x === b);
      for (const v of document.querySelectorAll('.view')) v.classList.toggle('active', v.id === 'view-' + b.dataset.view);
      if (b.dataset.view === 'env') { runDoctor(); selfUpdate('check'); }
      /* perf view removed */
    };
  }
  bindSettings();
  wireRecipe();

  // modes
  for (const b of $('modes').children) b.onclick = () => setMode(b.dataset.mode);
  // size / frames
  $('tier').onchange = () => { toggleCustomSize(); updateSizeHint(); updateCmdPreview(); };
  $('seconds').oninput = updateSecondsHint;
  // sampler / audio: follow the recommendation until the user takes over
  $('sampler').onchange = () => { S.samplerTouched = true; syncSampler(); updateCmdPreview(); };
  // 音频已改成全自动（跟随提示词/参考音轨），不再有手动开关
  if ($('checkpoint')) $('checkpoint').onchange = () => {
    // 手选权重时不要跑 ensureTurboLora —— 它会 applyEngine() 把权重改回方案默认值
    try { syncSampler(); syncAudio(); updateCmdPreview(); }
    catch (e) { console.warn('ckpt change', e); }
    finally {
      $('checkpoint').title = $('checkpoint').value;
      renderCkptFit();
    }
  };
  $('steps').oninput = () => { syncSampler(); renderLoraWarn(); updateCmdPreview(); };
  // lora
  $('btn-lora-add').onclick = () => {
    const name = $('loraPick').value;
    if (!name) return;
    if (S.loras.some((l) => l.name === name)) { toast('已添加过了'); return; }
    const quantized = /int4|nvfp4/i.test($('checkpoint').value);
    S.loras.push({ name, strength: Number($('loraStrength').value || 1), how: quantized ? 'branch' : 'fold' });
    // 名字里写了步数的 LoRA 直接改写步数：4step→4、6step→6、8step→8、20step→20
    const st = turboSteps(name);
    if (st && $('steps')) {
      $('steps').value = String(st);
      toast('已按 LoRA 把步数改成 ' + st + ' 步');
    }
    renderLoraChips(); syncModeFields(); syncSampler(); syncAudio(); updateCmdPreview();
  };
  $('btn-lora-turbo').onclick = () => {
    // The accelerator now lives inside the engine preset; this shortcut just
    // re-picks the universal 8-step recipe for the current mode.
    applyEngine('lx2v-8');
    const e = currentEngine();
    toast(e ? '已切到「' + e.label + '」' : '当前模式没有 8 步方案');
  };
  // refs: slots own the pickers now (click a slot, drag onto a slot)
  $('fileInput').onchange = async (ev) => {
    const kind = (pickDef && pickDef.kind) || $('refKind').value;
    await uploadFiles(ev.target.files, kind);
    ev.target.value = '';
  };

  // ---------------------------------------------------- drag & drop anywhere
  const IMG_EXT = /\.(png|jpe?g|webp|bmp|gif)$/i;
  let dropDepth = 0;

  async function uploadDropped(files) {
    if (!files || !files.length) return;
    // dropping a still into a text-to-video session is almost always meant as a first frame
    const first = files[0];
    const looksImage = /^image\//.test(first.type) || IMG_EXT.test(first.name);
    if (looksImage && (S.mode === 't2v')) {
      setMode('i2v');
      toast('已切到「图生视频」，图片作为首帧');
    }
    const defs0 = slotDefs();
  const emptyDef = defs0.find((d) => !S.refs.some((r) => r.kind === d.kind)) || defs0[0];
  const kind = emptyDef ? emptyDef.kind : 'ref';
    let added = 0;
    for (const f of files) {
      try {
        const r = await fetch('/api/upload?name=' + encodeURIComponent(f.name), { method: 'POST', body: f });
        const j = await r.json();
        if (j.error) throw new Error(j.error);
        addRef(kind, j.path);
        added++;
      } catch (e) { toast('上传失败：' + f.name + ' — ' + e.message, true); }
    }
    if (added) toast('已加入 ' + added + ' 个参考素材');
  }

  window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; dropDepth++; showDropOverlay(true); });
  window.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  window.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; dropDepth--; if (dropDepth <= 0) { dropDepth = 0; showDropOverlay(false); } });
  window.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dropDepth = 0; showDropOverlay(false);
    await uploadDropped(e.dataTransfer.files);
  });
  // A loaded picture should never start the browser's own "drag the file out" gesture.
  window.addEventListener('dragstart', (e) => {
    const t = e.target;
    if (t && /^(IMG|VIDEO|CANVAS)$/.test(t.tagName)) e.preventDefault();
  });
  // run
  $('btn-run').onclick = startRender;
  $('btn-cancel').onclick = cancelJob;
  $('btn-dice').onclick = () => { $('seed').value = Math.floor(Math.random() * 2147483647); updateCmdPreview(); };
  $('btn-clear-log').onclick = () => clearLog('log');
$('btn-fold-log').onclick = () => {
  const folded = !$('log').classList.contains('folded');
  $('log').classList.toggle('folded', folded);
  $('btn-fold-log').textContent = folded ? '展开' : '收起';
  try { localStorage.setItem('tela.log.folded', folded ? '1' : '0'); } catch (e) { /* ignore */ }
  if (!folded) $('log').scrollTop = $('log').scrollHeight;
};
try {
  // folded unless the user explicitly opened it last time
  const stored = localStorage.getItem('tela.log.folded');
  const folded = stored === null ? true : stored === '1';
  $('log').classList.toggle('folded', folded);
  $('btn-fold-log').textContent = folded ? '展开' : '收起';
} catch (e) { /* ignore */ }
  $('autoscroll').onchange = () => {
    if ($('autoscroll').checked) $('log').scrollTop = $('log').scrollHeight;
  };
  $('btn-refresh').onclick = () => loadState().then(() => toast('已刷新'));
  $('btn-reveal-outputs').onclick = () => api('/api/reveal', { method: 'POST', body: JSON.stringify({ which: 'outputs' }) });
  $('btn-reveal-recent').onclick = $('btn-reveal-outputs').onclick;
  $('btn-reveal-gallery').onclick = $('btn-reveal-outputs').onclick;
  $('btn-reveal-runtime').onclick = () => api('/api/reveal', { method: 'POST', body: JSON.stringify({ which: 'runtime' }) });
  $('btn-run-doctor').onclick = runDoctor;
  // gallery filter
  for (const b of $('galleryFilter').children) {
    b.onclick = () => {
      S.galleryFilter = b.dataset.filter;
      for (const x of $('galleryFilter').children) x.classList.toggle('on', x === b);
      renderGallery();
    };
  }
  // update
  $('btn-check-update').onclick = () => startUpdate('check');
  $('btn-do-update').onclick = () => {
    if (!confirm('升级会下载新版本并切换 runtime\\current，模型与产物不受影响。继续？')) return;
    startUpdate('run');
  };
  // self update (this UI's own source, bundled with the Electron shell)
  $('btn-self-check').onclick = () => pollUiUpdate(false);
  $('btn-self-update').onclick = () => selfUpdate('apply');
  $('btn-feedback').onclick = openFeedback;
  bindWindowControls();
  $('fb-close').onclick = closeFeedback;
  $('fb-send').onclick = openGithubIssue;
  $('fb-mail').onclick = sendFeedback;
  $('fb-save').onclick = saveFeedback;
  $('fb-token-save').onclick = saveRelayToken;
  loadRelay();
  $('audioNorm').onchange = async () => {
    const on = $('audioNorm').checked;
    try { await api('/api/config', { method: 'POST', body: { audioNorm: on } }); toast(on ? '已开启音频标准化' : '已关闭音频标准化'); }
    catch (e) { toast(e.message, true); }
  };
  $('fb-copy').onclick = async () => { const f = feedbackText(); const ok = await copyText('【' + (f.title || 'Tela 反馈') + '】\n\n' + f.text); toast(ok ? '已复制，可直接粘贴给作者' : '复制失败', !ok); };
  $('fb-modal').onclick = (ev) => { if (ev.target === $('fb-modal')) closeFeedback(); };
  if ($('btn-self-check')) $('btn-self-check').classList.toggle('hidden', false);
  // live command preview on any input change
  document.addEventListener('input', (ev) => {
    if (ev.target.closest('.form-panel')) updateCmdPreview();
  }, true);
  document.addEventListener('change', (ev) => {
    if (ev.target.closest('.form-panel')) updateCmdPreview();
  }, true);
  // shortcuts
  document.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') { ev.preventDefault(); startRender(); }
  });
}

async function startUpdate(action) {
  clearLog('upd-log');
  // 环境页里就带着升级日志，切过去即可
  switchView('env');
  try {
    const r = await api('/api/update', { method: 'POST', body: JSON.stringify({ action }) });
    applyJob(r.job);
    appendLog('upd-log', '$ ' + (action === 'check' ? '检查更新' : '升级') + ' …');
  } catch (e) { toast(e.message, true); }
}

// 更新说明直接写进共用的日志区，不另开卡片。
// Release notes panel. Every version we know about is printed in full — the
// previous "one header + two bullets" version hid most of the log.
function renderChangelog(r) {
  const box = $('upd-log');
  if (!box) return;
  const history = Array.isArray(r.history) ? r.history.slice() : [];
  if (!history.length) {
    const notes = Array.isArray(r.notes) ? r.notes : [];
    if (!notes.length) return;
    history.push({ version: r.available ? r.latest : r.current, released: r.released || '', notes });
  }
  const stamp = JSON.stringify(history);
  if (box.dataset.changelog === stamp) return;
  box.dataset.changelog = stamp;
  clearLog('upd-log');

  const rule = '─'.repeat(72);
  appendLog('upd-log', '更新日志 · 共 ' + history.length + ' 个版本（最新在上）');
  appendLog('upd-log', rule);
  history.forEach((h, i) => {
    if (i) appendLog('upd-log', '');
    const tag = i === 0 && r.available ? '  ← 新版本' : (i === 0 ? '  ← 当前版本' : '');
    const head = 'v' + (h.version || '?') + (h.released ? '   ' + h.released : '') + tag;
    appendLog('upd-log', head);
    appendLog('upd-log', '─'.repeat(Math.max(20, head.length)));
    for (const n of (h.notes || [])) appendLog('upd-log', '  •  ' + n);
  });
  appendLog('upd-log', rule);
  appendLog('upd-log', '更新源：' + ((S.self && S.self.repo) || '未配置') + ' @ ' + ((S.self && S.self.branch) || 'main'));
  box.scrollTop = 0;   // release notes read top-down, do not follow the tail
}
async function selfUpdate(action) {
  const note = $('self-note');
  try {
    if (action === 'apply') {
      if (!confirm('将下载并覆盖界面与外壳（app\\ 与 resources\\app），完成后界面自动重启。继续？')) return;
    }
    if (note) { note.className = 'hint'; note.textContent = '正在检查…'; }
    const r = await api('/api/self-update', { method: 'POST', body: { action } });
    if (!r.ok) {
      if (note) { note.className = 'hint warn'; note.textContent = r.error || '检查失败'; }
      return toast(r.error || '检查失败', true);
    }
    if (action === 'check') {
      applySelfUpdate({
        version: r.current, latest: r.latest, updateAvailable: r.available,
        repo: S.self && S.self.repo, branch: S.self && S.self.branch, configured: true,
      });
      renderChangelog(r);
      toast(r.available ? '发现新版本 v' + r.latest : '已是最新');
    } else {
      toast('已更新到 v' + r.latest + (r.shellApplied ? '（含外壳 ' + r.shellApplied + ' 个文件）' : '') + '，界面正在重启…');
      saveDraft(true);
      showRestartMask();
      if (window.telaShell && window.telaShell.relaunch) {
        // the shell owns the window: ask it to come back with the new files
        setTimeout(() => { try { window.telaShell.relaunch(); } catch (_) {} }, 1200);
      } else {
        waitForServer().then(() => location.reload());
      }
    }
  } catch (e) { toast(e.message, true); }
}

// ------------------------------------------------------------------ update pill
// Quietly ask the update source whether a newer UI exists, and surface it in
// the header. Runs on boot and then every 20 minutes.
const UPDATE_POLL_MS = 20 * 60 * 1000;
let updTimer = 0;

function showUpdatePill(latest) {
  const pill = $('badge-upd');
  if (!pill) return;
  if (!latest) { pill.classList.add('hidden'); pill.textContent = ''; return; }
  pill.textContent = '新版本 v' + latest;
  pill.classList.remove('hidden');
}

async function pollUiUpdate(silent) {
  try {
    const r = await api('/api/self-update', { method: 'POST', body: { action: 'check' } });
    if (!r || !r.ok) { if (!silent) toast((r && r.error) || '检查失败', true); return r; }
    showUpdatePill(r.available ? r.latest : '');
    if (!silent) {
      applySelfUpdate({
        version: r.current, latest: r.latest, updateAvailable: r.available,
        repo: S.self && S.self.repo, branch: S.self && S.self.branch, configured: true,
      });
      renderChangelog(r);
    }
    return r;
  } catch (e) { if (!silent) toast(e.message, true); }
}

function startUpdateWatch() {
  pollUiUpdate(true);
  clearInterval(updTimer);
  updTimer = setInterval(() => pollUiUpdate(true), UPDATE_POLL_MS);
  const pill = $('badge-upd');
  if (pill) {
    pill.onclick = async () => {
      switchView('env');
      await pollUiUpdate(false);
    };
  }
}


// One bounded sweep for engines and model folders the user forgot the path of.
async function runScan() {
  const modal = $('scan-modal');
  const body = $('scan-body');
  const note = $('scan-note');
  if (!modal) return;
  body.innerHTML = '<div class="scan-empty">正在扫描磁盘，最多 25 秒…</div>';
  note.textContent = '';
  modal.classList.remove('hidden');
  $('scan-close').onclick = () => modal.classList.add('hidden');
  let r;
  try { r = await api('/api/scan', { method: 'POST', body: {} }); } catch (e) { r = { error: e.message }; }
  if (!r || r.error) { body.innerHTML = '<div class="scan-empty">扫描失败：' + esc((r && r.error) || '未知错误') + '</div>'; return; }
  const rows = [];
  // Engine: one only (it is a single executable). Models: several, because
  // weights are commonly split between a ComfyUI install and a shared folder.
  const row = (kind, p, checked) => {
    const id = 'sc-' + rows.length;
    rows.push({ kind, path: p, id });
    const type = kind === 'engine' ? 'radio' : 'checkbox';
    const name = kind === 'engine' ? ' name="sc-engine"' : '';
    return '<label class="scan-row' + (checked ? ' on' : '') + '">'
      + '<input type="' + type + '"' + name + ' id="' + id + '"' + (checked ? ' checked' : '') + '>'
      + '<span class="scan-kind">' + (kind === 'engine' ? '引擎' : '模型') + '</span>'
      + '<span class="scan-path">' + esc(p) + '</span></label>';
  };
  let html = '';
  if (r.engine && r.engine.length) {
    html += '<div class="scan-h">找到 ' + r.engine.length + ' 个 tela 引擎目录（单选）</div>';
    r.engine.forEach((p, i) => { html += row('engine', p, i === 0); });
  } else html += '<div class="scan-h">没找到 tela 引擎目录</div>';
  if (r.models && r.models.length) {
    html += '<div class="scan-h">找到 ' + r.models.length + ' 个模型目录（可多选，会合并成一个视图）</div>';
    r.models.forEach((p, i) => { html += row('models', p, i === 0); });
  } else html += '<div class="scan-h">没找到模型目录（可在「模型」页指定）</div>';
  html += '<div class="scan-actions"><button class="btn primary" id="scan-apply">使用选中的路径</button></div>';
  body.innerHTML = html;
  $('scan-apply').onclick = async () => {
    const pick = (kind) => {
      const el = rows.filter((x) => x.kind === kind).map((x) => $(x.id)).find((e) => e && e.checked);
      return el ? rows.find((x) => x.id === el.id).path : '';
    };
    const picked = (kind) => rows.filter((x) => x.kind === kind)
      .map((x) => ({ p: x.path, el: $(x.id) })).filter((x) => x.el && x.el.checked).map((x) => x.p);
    const body2 = {};
    const eng = pick('engine');
    const mods = picked('models');
    if (eng) body2.telaRoot = eng;
    if (mods.length === 1) body2.models = mods[0];
    else if (mods.length > 1) body2.models = mods;
    if (!eng && !mods.length) return toast('先选一个路径', true);
    const res = await api('/api/config', { method: 'POST', body: body2 });
    if (res.error) return toast(res.error, true);
    modal.classList.add('hidden');
    toast(mods.length > 1 ? '已合并 ' + mods.length + ' 个模型目录，正在重新加载' : '已切换，正在重新加载');
    loadState();
  };
}
// ------------------------------------------------------------------ feedback
// Builds a prefilled GitHub issue: the user's words plus a short snapshot of
// their environment, so reports are actionable without extra back-and-forth.
function diagText() {
  const gpu = (S.perf && S.perf.gpu && S.perf.gpu.name) || (S.env && S.env.gpu && S.env.gpu.name) || '—';
  const lines = [
    '- 界面版本：' + ((S.self && S.self.version) || '—'),
    '- 引擎版本：' + (S.version || '—'),
    '- 显卡：' + (gpu || '—'),
    '- 系统：' + navigator.userAgent,
    '- 引擎路径：' + ((S.env && S.env.exe) || '—'),
    '- 模型目录：' + ((S.env && S.env.models) || '—'),
    '- 当前模式：' + S.mode,
  ];
  const tail = [...document.querySelectorAll('#log > div')].slice(-12).map((d) => d.textContent);
  if (tail.length) lines.push('', '最近日志：', '```', ...tail, '```');
  return lines.join('\n');
}

function feedbackContact() {
  const raw = (S.self && S.self.contact) || '';
  return String(raw).replace(/^mailto:/i, '').trim();
}

function openFeedback() {
  const modal = $('fb-modal');
  if (!modal) return;
  $('fb-title').value = '';
  $('fb-body').value = '';
  $('fb-diag').value = diagText();
  const repo = (S.self && S.self.repo) || 'lx9310/tela-ui';
  $('fb-repo').href = 'https://github.com/' + repo + '/issues';
  // Author-only plumbing stays out of end users' way: append ?setup=1 to the
  // page address to reveal the token box and the GitHub-account path.
  const author = new URLSearchParams(location.search).has('setup');
  const setup = $('fb-setup');
  if (setup) setup.classList.toggle('hidden', !author);
  const repoBtn = $('fb-repo');
  if (repoBtn) repoBtn.classList.toggle('hidden', !author);
  const ghBtn = $('fb-send');
  if (ghBtn) ghBtn.classList.toggle('hidden', !author);
  const hint = $('fb-hint');
  if (hint) {
    hint.textContent = '';
    hint.classList.add('hidden');
  }
  modal.classList.remove('hidden');
}

function closeFeedback() { const m = $('fb-modal'); if (m) m.classList.add('hidden'); }

function feedbackBody() {
  const title = $('fb-title').value.trim();
  const body = $('fb-body').value.trim();
  const diag = $('fb-diag').value.trim();
  return { title, body, diag };
}

function feedbackText() {
  const { title, body, diag } = feedbackBody();
  return { title, text: (body || '（在这里描述问题 / 期望）') + '\n\n---\n### 环境\n' + diag };
}

async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; }
  catch (_) {
    try {
      const ta = document.createElement('textarea');
      ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy'); ta.remove(); return ok;
    } catch (e) { return false; }
  }
}

let RELAY = { configured: false, repo: '' };

async function loadRelay() {
  try { RELAY = await (await fetch('/api/relay')).json(); } catch (_) {}
  const st = $('fb-relay-status');
  if (st) st.textContent = RELAY.configured
    ? '通道已配置（' + RELAY.repo + '），用户的反馈会直接变成该仓库的 Issue。'
    : '通道未配置：用户点「发送给作者」只会打开邮箱。填一个 fine-grained token（Issues 读写）并保存即可。';
  const main = $('fb-mail');
  if (main) main.textContent = RELAY.configured ? '直接提交' : '发送给作者';
  // Never force the author box open: `?setup=1` is the only way in for a
  // configured build, and a plain reload must not undo that.
  const setup = $('fb-setup');
  if (setup && RELAY.configured) setup.classList.add('hidden');
  return RELAY;
}

async function saveRelayToken() {
  const token = ($('fb-token') || {}).value || '';
  if (!token.trim()) { toast('先粘贴 token', true); return; }
  try {
    const r = await api('/api/relay', { method: 'POST', body: { token: token.trim() } });
    if (r && r.ok) {
      $('fb-token').value = '';
      await loadRelay();
      toast('反馈通道已保存');
    } else toast((r && r.error) || '保存失败', true);
  } catch (e) { toast(e.message, true); }
}

async function sendFeedback() {
  const { title, body, diag } = feedbackBody();
  if (!title) { toast('先写一句标题', true); $('fb-title').focus(); return; }
  const text = (body || '（在这里描述问题 / 期望）') + '\n\n---\n### 环境\n' + diag;
  const out = $('fb-status');
  const btn = $('fb-mail');
  if (out) { out.classList.remove('hidden', 'ok', 'bad'); out.innerHTML = '<span class="mut">正在提交…</span>'; }
  if (btn) btn.disabled = true;
  let r = null;
  try {
    r = await api('/api/feedback', { method: 'POST', body: { title, text } });
  } catch (e) {
    r = { ok: false, code: 'network', message: '连不上本机服务：' + e.message, hint: '界面进程可能刚重启，刷新一下页面再试。' };
  } finally {
    if (btn) btn.disabled = false;
  }
  paintFeedbackResult(out, r);
  if (r && r.ok && r.issue && r.issue.number) {
    toast('✓ 已提交给作者：#' + r.issue.number);
    return;
  }
  toast('✗ 没提交成功：' + (r.message || '未知原因'), true);
  // Still give them the offline way out, without hiding what failed.
  const copied = await copyText('【' + title + '】\n\n' + text);
  if (copied && out) {
    const tip = document.createElement('span');
    tip.className = 'mut';
    tip.textContent = '内容已复制到剪贴板，可以直接发给作者。';
    out.appendChild(tip);
  }
}


// A feedback attempt must always end with something visible: green with the issue
// number, or red with the exact reason plus what to do next.
function paintFeedbackResult(el, r) {
  if (!el) return;
  el.classList.remove('hidden', 'ok', 'bad');
  const rows = [];
  const ok = !!(r && r.ok && r.issue && r.issue.number);
  el.classList.add(ok ? 'ok' : 'bad');
  if (ok) {
    rows.push('<b>✓ 已提交到 ' + esc(r.issue.repo || '') + ' #' + r.issue.number + '</b>');
    if (r.issue.url) rows.push('<a href="' + esc(r.issue.url) + '" target="_blank" rel="noopener">打开这条 issue</a>');
    if (r.path) rows.push('<span class="mut">本地也存了一份：' + esc(r.path) + '</span>');
    el.innerHTML = rows.join('');
    return;
  }
  const code = (r && r.code) || '';
  const msg = (r && (r.message || r.error)) || '未知原因';
  rows.push('<b>✗ 没有提交成功</b>');
  rows.push('<span>' + esc(msg) + '</span>');
  if (r && r.hint) rows.push('<span class="hint">' + esc(r.hint) + '</span>');
  if (code) rows.push('<span class="mut">错误码 ' + esc(code) + (r && r.repo ? ' · ' + esc(r.repo) : '') + '</span>');
  if (r && r.via === 'file') rows.push('<span class="mut">反馈已写入本地：' + esc(r.path || '') + '</span>');
  rows.push('<span class="fb-actions">'
    + '<button class="btn mini" data-act="copy">复制错误详情</button>'
    + '<button class="btn mini" data-act="file">存成文件</button>'
    + '<a class="btn mini" href="' + esc(issueUrl()) + '" target="_blank" rel="noopener">去 GitHub 提</a>'
    + '</span>');
  el.innerHTML = rows.join('');
  const errText = '【反馈失败】' + msg + (r && r.hint ? '\n处理建议：' + r.hint : '') + (code ? '\n错误码：' + code : '');
  for (const b of el.querySelectorAll('[data-act]')) {
    b.onclick = async () => {
      if (b.dataset.act === 'copy') { await copyText(errText + '\n\n' + ($('fb-diag') ? $('fb-diag').value : '')); toast('错误详情已复制'); }
      else { await saveFeedbackFile(); }
    };
  }
}

function issueUrl() {
  const repo = (S.self && S.self.repo) || (S.updateSelf && S.updateSelf.repo) || 'lx9310/tela-ui';
  return 'https://github.com/' + repo + '/issues/new';
}

function paintMailFallback(copied, mailed) {
  const el = $('fb-status');
  if (!el) return;
  el.classList.remove('hidden', 'ok', 'bad', 'info');
  el.classList.add(copied ? 'info' : 'bad');
  const rows = [];
  rows.push('<b>' + (copied ? '✓ 已准备好，发给作者就行' : '✗ 没能写入剪贴板') + '</b>');
  if (RELAY.configured) {
    rows.push('<span>这条反馈没有直接提交成功，内容已经复制好了，粘到微信 / QQ 发给作者即可。</span>');
  } else {
    rows.push('<span>这个版本没有配置自动提交通道，点「发送给作者」＝把内容复制好，再发给作者。</span>');
  }
  if (mailed) rows.push('<span class="mut">已尝试打开邮箱客户端；没弹出就直接用剪贴板里的内容。</span>');
  rows.push('<span class="fb-actions">'
    + '<button class="btn mini" data-act="copy">复制全部</button>'
    + '<button class="btn mini" data-act="file">存成文件</button>'
    + '</span>');
  el.innerHTML = rows.join('');
  for (const b of el.querySelectorAll('[data-act]')) {
    b.onclick = async () => {
      const title = ($('fb-title') || {}).value || 'Tela 反馈';
      const body = ($('fb-body') || {}).value || '';
      const diag = ($('fb-diag') || {}).value || '';
      const all = '【' + title + '】\n\n' + body + '\n\n---\n### 环境\n' + diag;
      if (b.dataset.act === 'copy') { await copyText(all); toast('已复制'); }
      else { await saveFeedbackFile(); }
    };
  }
}

async function mailFeedback(title, text) {
  const mail = feedbackContact();
  const copied = await copyText('【' + title + '】\n\n' + text);
  paintMailFallback(copied, !!mail);
  if (!mail) {
    toast(copied ? '内容已复制，粘贴发给作者即可' : '没能写入剪贴板，请手动全选复制', !copied);
    return;
  }
  const subject = 'Tela 反馈：' + title;
  const max = 1500;
  const bodyTrim = text.length > max ? text.slice(0, max) + '\n…（完整内容已复制到剪贴板）' : text;
  window.location.href = 'mailto:' + encodeURIComponent(mail) + '?subject=' + encodeURIComponent(subject) +
    '&body=' + encodeURIComponent(bodyTrim);
  toast(copied ? '内容已复制，并尝试打开邮箱；没弹出就粘贴到微信或 QQ 发给作者' : '已尝试打开邮箱客户端', !copied);
}
async function saveFeedback() {
  const { title, body, diag } = feedbackBody();
  if (!title) { toast('先写一句标题', true); $('fb-title').focus(); return; }
  try {
    const r = await api('/api/feedback', { method: 'POST', body: { title, text: (body || '') + '\n\n---\n### 环境\n' + diag } });
    toast(r && r.ok ? '已保存到 runtime\\feedback' : '保存失败', !(r && r.ok));
  } catch (e) { toast(e.message, true); }
}

function openGithubIssue() {
  const { title, body, diag } = feedbackBody();
  if (!title) { toast('先写一句标题', true); $('fb-title').focus(); return; }
  const repo = (S.self && S.self.repo) || 'lx9310/tela-ui';
  const text = (body || '（在这里描述问题 / 期望）') + '\n\n---\n### 环境\n' + diag;
  window.open('https://github.com/' + repo + '/issues/new?title=' + encodeURIComponent(title) +
              '&body=' + encodeURIComponent(text), '_blank', 'noopener');
  closeFeedback();
}

// Programmatic intro: concentric rings spin up, the wordmark fades in and a
// progress hairline sweeps across. No asset, no decode, so it is instant on any
// machine and it inherits the active theme through CSS variables.
function runSplash() {
  const box = $('splash');
  if (!box) return Promise.resolve();
  try {
    if (sessionStorage.getItem('tela.splash') === 'done') { box.remove(); return Promise.resolve(); }
  } catch (e) { /* ignore */ }
  const bar = $('bootProgress');
  document.body.classList.add('splashing');

  const finish = (reason) => {
    if (box.dataset.done) return;
    box.dataset.done = '1';
    try { sessionStorage.setItem('tela.splash', 'done'); } catch (e) { /* ignore */ }
    box.classList.add('done');
    document.body.classList.remove('splashing');
    setTimeout(() => { box.remove(); }, 520);
    if (reason) console.log('[splash] ' + reason);
  };

  if (bar) requestAnimationFrame(() => { bar.style.width = '100%'; });
  // ~1s: long enough to read the mark, short enough to never feel like waiting
  const t = setTimeout(() => finish('done'), 1080);
  box.onclick = () => { clearTimeout(t); finish('clicked'); };
  return new Promise((resolve) => {
    const iv = setInterval(() => {
      if (box.dataset.done) { clearInterval(iv); resolve(); }
    }, 60);
  });
}

// ---------------------------------------------------------------- theme
// The stored value is a *mode*: 'light' | 'dark' | 'auto'. Whatever we resolve is
// written to <html data-theme>, so the CSS only ever sees light/dark.
function themeMode() {
  try {
    const v = localStorage.getItem('tela.theme');
    return v === 'light' || v === 'dark' || v === 'auto' ? v : 'auto';
  } catch (e) { return 'auto'; }
}
function systemDark() {
  return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}
function currentTheme() {
  const m = themeMode();
  return m === 'auto' ? (systemDark() ? 'dark' : 'light') : m;
}

function applyTheme(t, persist) {
  const mode = t === 'light' || t === 'dark' || t === 'auto' ? t : 'auto';
  const theme = mode === 'auto' ? (systemDark() ? 'dark' : 'light') : mode;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  if (persist) { try { localStorage.setItem('tela.theme', mode); } catch (e) { /* ignore */ } }
  syncThemeButton();
}

function bindTheme() {
  applyTheme(currentTheme(), false);
  const btn = $('btn-theme');
  if (!btn) return;
  btn.onclick = () => {
    const m = themeMode();
    applyTheme(m === 'light' ? 'dark' : m === 'dark' ? 'auto' : 'light', true);
    paintSettings();
  };

  // follow the OS only while the user has not chosen explicitly
  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      let stored = null;
      try { stored = localStorage.getItem('tela.theme'); } catch (e) { /* ignore */ }
      if (!stored) applyTheme(mq.matches ? 'dark' : 'light', false);
    };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
  }
}

// ---------------------------------------------------------- recent (fold)
// The recent rail is a third column: collapsed it costs nothing, expanded it
// borrows width from the preview. The toggle lives both in the tab bar (so it
// stays reachable when the rail is hidden) and in the rail header.
function bindRecentPanel() {
  const grid = document.querySelector('.render-grid');
  const rail = $('recentPanel');
  const inRail = $('btn-toggle-recent');
  const inBar = $('btn-rail-toggle');
  if (!grid || !rail) return;
  const KEY = 'tela.recent.rail';
  const apply = (open) => {
    grid.classList.toggle('rail-off', !open);
    rail.classList.toggle('collapsed', !open);
    if (inBar) {
      inBar.textContent = open ? '▤' : '▥';
      inBar.title = open ? '收起最近产物' : '展开最近产物';
      inBar.classList.toggle('on', open);
    }
    if (inRail) inRail.title = open ? '收起最近产物' : '展开最近产物';
  };
  let open = true;
  try { open = localStorage.getItem(KEY) !== '0'; } catch (e) { /* ignore */ }
  apply(open);
  const flip = () => {
    open = !open;
    apply(open);
    try { localStorage.setItem(KEY, open ? '1' : '0'); } catch (e) { /* ignore */ }
    if (open) renderRecent();
  };
  if (inRail) inRail.onclick = flip;
  if (inBar) inBar.onclick = flip;
}

// ------------------------------------------------------------------ window chrome
const WIN_ICON_MAX = '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><rect x="2.6" y="2.6" width="6.8" height="6.8" rx="1.1" fill="none" stroke="currentColor" stroke-width="1.1"/></svg>';
const WIN_ICON_RESTORE = '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><rect x="2.4" y="3.7" width="5.5" height="5.5" rx="1" fill="none" stroke="currentColor" stroke-width="1.05"/><path d="M4.3 3.7v-.6a1.3 1.3 0 0 1 1.3-1.3h3.2a1.3 1.3 0 0 1 1.3 1.3v3.2a1.3 1.3 0 0 1-1.3 1.3h-.6" fill="none" stroke="currentColor" stroke-width="1.05"/></svg>';

function bindWindowControls() {
  const bar = $('wctl');
  const shellApi = window.telaShell;
  if (!bar) return;
  if (!shellApi) { bar.classList.add('hidden'); return; }
  document.body.classList.add('shell-window');
  bar.classList.remove('hidden');
  const maxBtn = $('btn-win-max');
  $('btn-win-min').onclick = () => shellApi.minimize();
  maxBtn.onclick = () => shellApi.toggleMaximize();
  $('btn-win-close').onclick = () => shellApi.close();
  const applyMax = (on) => {
    maxBtn.innerHTML = on ? WIN_ICON_RESTORE : WIN_ICON_MAX;
    maxBtn.title = on ? '还原' : '最大化';
    maxBtn.setAttribute('aria-label', maxBtn.title);
  };
  Promise.resolve(shellApi.isMaximized()).then(applyMax).catch(() => {});
  shellApi.onMaximizeChange(applyMax);
}

// ------------------------------------------------------------------ boot
// ------------------------------------------------------------------ draft session
// An in-app update restarts the server and reloads this page. Everything the
// user typed (mode, prompt, knobs, LoRA chain, uploaded references) is stashed
// in localStorage so the reload comes back to exactly the same form.
const DRAFT_KEY = 'tela.draft.v1';
let RESTORE_LOCK = false;
let DRAFT = null;
let draftTimer = 0;

function draftTargets() {
  return ['prompt', 'negative', 'seconds', 'steps', 'seed', 'sampler', 'audio', 'cfg', 'shift', 'tier']
    .map((id) => document.getElementById(id))
    .filter(Boolean);
}

function captureDraft() {
  const val = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };
  return {
    at: Date.now(),
    mode: S.mode,
    ratio: S.ratio,
    prompt: val('prompt'),
    negative: val('negative'),
    tier: val('tier'),
    seconds: val('seconds'),
    steps: val('steps'),
    seed: val('seed'),
    sampler: val('sampler'),
    audio: val('audio'),
    cfg: val('cfg'),
    shift: val('shift'),
    loras: (S.loras || []).map((l) => ({ name: l.name, weight: l.weight, mode: l.mode })),
    refs: (S.refs || []).map((r) => ({ kind: r.kind, path: r.path, name: r.name, rel: r.rel })),
    tab: (document.querySelector('#tabs button.active') || {}).dataset ?
      (document.querySelector('#tabs button.active').dataset.view || 'render') : 'render',
  };
}

function saveDraft(force) {
  try {
    const d = captureDraft();
    localStorage.setItem(DRAFT_KEY, JSON.stringify(d));
    DRAFT = d;
  } catch (_) { /* quota / private mode */ }
}

function bindDraftWatch() {
  const bump = () => { clearTimeout(draftTimer); draftTimer = setTimeout(() => saveDraft(), 350); };
  draftTargets().forEach((el) => {
    el.addEventListener('input', bump);
    el.addEventListener('change', bump);
  });
  ['ratios', 'engines', 'lora-list', 'slots'].forEach((id) => {
    const box = document.getElementById(id);
    if (box) box.addEventListener('click', bump);
  });
  window.addEventListener('beforeunload', () => saveDraft(true));
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveDraft(true); });
}

// Runs before the state arrives: restore what does not depend on the model list.
function restoreDraft() {
  let d = null;
  try { d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null'); } catch (_) { d = null; }
  if (!d) return;
  DRAFT = d;
  if (d.mode) { try { setMode(d.mode); } catch (_) {} }
  const set = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined && v !== null && v !== '') el.value = v; };
  set('prompt', d.prompt);
  set('negative', d.negative);
  set('seconds', d.seconds);
  set('steps', d.steps);
  set('seed', d.seed);
  set('sampler', d.sampler);
  set('audio', d.audio);
  set('cfg', d.cfg);
  set('shift', d.shift);
  if (d.ratio) { S.ratio = d.ratio; try { renderRatios(); } catch (_) {} }
  try { updateCmdPreview(); } catch (_) {}
}

// Runs after /api/state: LoRA chain and references need the model inventory and
// the upload registry, so they are re-attached here.
function applyDraftAfterState() {
  const d = DRAFT;
  if (!d) return;
  if (d.tier) { const el = document.getElementById('tier'); if (el) { el.value = d.tier; el.dispatchEvent(new Event('change')); } }
  if (Array.isArray(d.loras) && d.loras.length) {
    const have = new Set(((S.models && S.models.loras) || []).map((l) => l.name));
    S.loras = d.loras.filter((l) => have.has(l.name)).map((l) => ({ name: l.name, weight: l.weight, mode: l.mode }));
    S.loraTouched = true;
    try { renderLoraChips(); } catch (_) {}
  }
  if (Array.isArray(d.refs) && d.refs.length) {
    S.refs = [];
    for (const r of d.refs) {
      if (!r || !r.path) continue;
      try { addRef(r.kind, r.path, r.rel || ''); } catch (_) {}
    }
  }
  // Engines re-pin steps/sampler while the state loads, so the user's typed
  // knobs are applied one final time — this is a restore, not a default.
  try { syncModeFields(); } catch (_) {}
  const set2 = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined && v !== null && v !== '') el.value = v; };
  set2('steps', d.steps);
  set2('seconds', d.seconds);
  set2('seed', d.seed);
  set2('sampler', d.sampler);
  set2('cfg', d.cfg);
  set2('shift', d.shift);
  set2('audio', d.audio);
  try { renderLoraWarn(); } catch (_) {}
  try { updateCmdPreview(); } catch (_) {}
  if (d.tab && d.tab !== 'render') {
    const btn = document.querySelector('#tabs button[data-view="' + d.tab + '"]');
    if (btn) btn.click();
  }
}

function showRestartMask() {
  let m = document.getElementById('restart-mask');
  if (!m) {
    m = document.createElement('div');
    m.id = 'restart-mask';
    m.innerHTML = '<div class="rm-box"><div class="rm-spin"></div><b>界面正在重启…</b>'
      + '<span>正在等新版本起来，你填的内容和参考图已经存好，回来自动还原。</span></div>';
    document.body.appendChild(m);
  }
  m.classList.remove('hidden');
}

// Poll until the restarted server answers again (max 2 minutes).
function waitForServer(maxSec) {
  const deadline = Date.now() + (maxSec || 120) * 1000;
  return new Promise((resolve) => {
    const tick = async () => {
      try {
        const r = await fetch('/api/state?ping=1', { cache: 'no-store' });
        if (r.ok) { resolve(true); return; }
      } catch (_) { /* still down */ }
      if (Date.now() > deadline) { resolve(false); return; }
      setTimeout(tick, 900);
    };
    setTimeout(tick, 600);
  });
}

function reloadKeepingDraft() {
  saveDraft(true);
  location.reload();
}
(async function boot() {
  bindTheme();
  wire();
  startUpdateWatch();
  bindLightbox();
  bindPolish();
  bindRecentPanel();
  bindDraftWatch();
  setMode('t2v');
  RESTORE_LOCK = true;
  restoreDraft();
  let booted = false;
  for (let attempt = 0; attempt < 3 && !booted; attempt++) {
    try { await loadState(); booted = true; }
    catch (e) {
      if (attempt === 2) {
        // The server restarts itself after a UI update; keep the form usable and
        // keep retrying instead of leaving a dead page behind.
        toast('后端还没就绪，正在重连…', true);
        waitForServer().then(() => reloadKeepingDraft());
      } else {
        await new Promise((r) => setTimeout(r, 700));
      }
    }
  }
  applyDraftAfterState();
  setTimeout(() => { RESTORE_LOCK = false; }, 1500);
  connectSSE();
  // first run: fill the GPU badge from doctor in the background
  runDoctor().catch(() => {});
  // first run: show newest output
  if (S.outputs.length) showResult(S.outputs[0]);
  else $('result').innerHTML = '<div class="empty">填好提示词，按 Ctrl+Enter 开始</div>';
  // last: play the intro over an already-warm console
  await runSplash();
})();
