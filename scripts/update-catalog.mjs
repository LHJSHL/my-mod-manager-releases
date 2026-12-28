#!/usr/bin/env node
// 我的模组管家：上游目录自动采集
// 默认（GitHub Actions）：读取 latest Release 的 catalog.json → 检查上游 → 有变化就递增 catalogVersion 并发布回 latest Release。
// 本地调试：node scripts/update-catalog.mjs --dry-run --file .\catalog.json
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const REPO = process.env.CATALOG_REPO || 'LHJSHL/my-mod-manager-releases';
const TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
const USER_AGENT = 'MyModManager-CatalogUpdater/1.0';
const args = process.argv.slice(2);
const flag = name => args.includes(name);
const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : ''; };
const dryRun = flag('--dry-run');
const localFile = opt('--file');
const publish = !dryRun && !localFile;

// ---------- 可自动采集的上游规则 ----------
// 直接下载型：下载官方安装包，重新计算 size + sha256；如果官网安装包变了，目录会跟着更新。
// 注意：WeMod 的 /download/direct 每次返回的安装器字节不同（大小相同、SHA 变化），不能固定哈希，已改为只打开官方页面；这里留空，以后有稳定直链的项目再加。
const DIRECT_DOWNLOADS = {};
// GitHub Releases 监控：只记录最新 tag 并提示人工确认完整包（用于没有稳定直链的汉化/便携包）。
const GITHUB_WATCH = {
  'cheat-engine-translation': {
    repo: '3DMXM/Cheat-Engine-CN',
    note: 'Cheat Engine 汉化文本仓库有新 Release；请到 3DM Mod站 140848 确认小莫的 7.7 完整中文包是否同步更新，再决定是否替换内置 CE 包（或让用户填自定义下载地址）。',
  },
};

const apiHeaders = () => ({ 'User-Agent': USER_AGENT, Accept: 'application/vnd.github+json', ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}) });
const sleep = ms => new Promise(r => setTimeout(r, ms));

function log(...a) { console.log(...a); }
function warn(...a) { console.warn('WARN', ...a); }

async function httpBuffer(url, { timeoutMs = 30000, headers = {} } = {}) {
  const h = { 'User-Agent': USER_AGENT, ...headers };
  try {
    const res = await fetch(url, { redirect: 'follow', headers: h, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return Buffer.from(await res.arrayBuffer());
  } catch (e) {
    // Windows 本机调试时，Node 的 HTTPS 可能被安全软件证书拦截；回退到系统 curl.exe（GitHub Actions Linux 不会走这里）。
    if (process.platform === 'win32') {
      const tmp = path.join(os.tmpdir(), 'mm-catalog-' + crypto.randomBytes(6).toString('hex'));
      const cargs = ['-sS', '-L', '-f', '--ssl-no-revoke', '--max-time', String(Math.max(10, Math.round(timeoutMs / 1000))), '-A', USER_AGENT, ...Object.entries(h).filter(([k]) => k.toLowerCase() !== 'user-agent').flatMap(([k, v]) => ['-H', `${k}: ${v}`]), '-o', tmp, '-w', '%{http_code}', url];
      try {
        const r = spawnSync('curl.exe', cargs, { encoding: 'utf8', windowsHide: true, timeout: timeoutMs + 15000 });
        const code = String(r.stdout || '').trim();
        if (r.status === 0 && code === '200' && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) return fs.readFileSync(tmp);
      } catch {} finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
    }
    throw e;
  }
}
async function httpJson(url, opts) { return JSON.parse((await httpBuffer(url, opts)).toString('utf8')); }

function validateToolDownload(tool) {
  if (!tool || !tool.download) return;
  const d = tool.download;
  if (!d.url || !/^https?:\/\//i.test(d.url) || !Number.isFinite(Number(d.size)) || !/^[a-f0-9]{64}$/.test(String(d.sha256 || ''))) throw new Error('catalog 中 ' + (tool.id || '?') + ' 的 download 字段不完整');
}

async function main() {
  let release = null, oldAsset = null, catalog;
  if (localFile) {
    catalog = JSON.parse(fs.readFileSync(path.resolve(localFile), 'utf8'));
  } else {
    if (!TOKEN) throw new Error('缺少 GH_TOKEN / GITHUB_TOKEN（GitHub Actions 会自动提供）');
    release = await httpJson(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: apiHeaders() });
    oldAsset = (release.assets || []).find(a => a.name === 'catalog.json');
    if (!oldAsset) throw new Error('latest Release 中没有 catalog.json 附件：' + release.tag_name);
    catalog = await httpJson(oldAsset.browser_download_url);
  }
  if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.tools) || !Array.isArray(catalog.sites)) throw new Error('catalog.json 结构不正确');
  const before = JSON.stringify({ sites: catalog.sites, tools: catalog.tools });
  const changes = [], warnings = [];
  let stateChanged = false;
  const now = new Date();

  // 1) 上游直链安装包：自动重算大小/SHA-256
  for (const [id, rule] of Object.entries(DIRECT_DOWNLOADS)) {
    const tool = catalog.tools.find(t => t.id === id);
    if (!tool || !tool.download) continue;
    try {
      const buf = await httpBuffer(rule.url, { timeoutMs: 45000, headers: { Accept: '*/*' } });
      if (buf.length < (rule.minBytes || 1024)) throw new Error('安装包太小（' + buf.length + ' 字节）');
      if (rule.requireMZ && !(buf[0] === 0x4d && buf[1] === 0x5a)) throw new Error('不是 Windows PE 文件（可能被 Cloudflare/反爬页替换）');
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      if (Number(tool.download.size) !== buf.length || tool.download.sha256 !== sha) {
        changes.push(`${id}: 官方安装包更新 ${tool.download.size} → ${buf.length} 字节，SHA-256 ${String(tool.download.sha256).slice(0, 12)}… → ${sha.slice(0, 12)}…`);
        tool.download.size = buf.length; tool.download.sha256 = sha; tool.updatedAt = now.toISOString();
      } else log(`unchanged ${id}: ${buf.length} bytes`);
    } catch (e) { warnings.push(`${id}: 无法自动更新安装包（${e.message}）；保留旧目录，如官网确有新版请人工确认`); }
  }

  // 2) GitHub Releases 监控：记录最新 tag；新 tag 只提示人工确认，不擅自替换完整包
  const state = (catalog.upstreamState && typeof catalog.upstreamState === 'object') ? catalog.upstreamState : (catalog.upstreamState = {});
  for (const [key, rule] of Object.entries(GITHUB_WATCH)) {
    try {
      const rel = await httpJson(`https://api.github.com/repos/${rule.repo}/releases/latest`, { headers: apiHeaders() });
      const tag = String(rel.tag_name || ''); const prev = (state[key] && state[key].tag) || '';
      if (tag && tag !== prev) {
        state[key] = { ...(state[key] || {}), repo: rule.repo, tag, checkedAt: now.toISOString() }; stateChanged = true;
        if (prev) warnings.push(`${rule.repo}: 最新 Release ${prev} → ${tag}。${rule.note}`);
        else log(`recorded ${rule.repo} latest tag=${tag}`);
      } else { if (!state[key] || !state[key].repo) state[key] = { ...(state[key] || {}), repo: rule.repo, tag }; log(`unchanged ${rule.repo}: ${tag}`); }
    } catch (e) { warnings.push(`${rule.repo}: 无法查询 GitHub Releases（${e.message}）`); }
  }

  // 3) 导航站/仓库链接健康检查：只报告异常，不自动跟随不明跳转
  if (!flag('--no-link-check')) for (const site of [...catalog.sites, ...catalog.tools]) {
    const url = site.url; if (!url || !/^https?:\/\//i.test(url)) continue;
    try {
      const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 15000);
      try { const res = await fetch(url, { method: 'GET', redirect: 'follow', headers: { 'User-Agent': USER_AGENT }, signal: ctrl.signal }); if (res.status >= 400) warnings.push(`${site.id || site.name}: 链接返回 HTTP ${res.status}（${url}）`); }
      finally { clearTimeout(timer); }
    } catch (e) { warnings.push(`${site.id || site.name}: 链接检查失败（${e.message || e}）`); }
  }

  const dataChanged = JSON.stringify({ sites: catalog.sites, tools: catalog.tools }) !== before || stateChanged;
  for (const w of warnings) warn(w);
  if (dryRun) {
    log(`DRY RUN: dataChanged=${dataChanged} changes=${changes.length} warnings=${warnings.length}`);
    for (const c of changes) log('  CHANGE', c);
    return;
  }
  if (!dataChanged && !changes.length && !localFile) { log('没有需要发布的目录变化'); return; }
  if (localFile && !dataChanged) { log('本地目录没有数据变化（不发布）'); return; }
  if (localFile) { log('本地 --file 模式不自动发布；请把文件上传到 Release 或在 Actions 中运行'); return; }

  catalog.catalogVersion = now.toISOString().slice(0, 10) + '.' + now.toISOString().slice(11, 16).replace(':', '');
  catalog.updatedAt = now.toISOString();
  const buf = Buffer.from(JSON.stringify(catalog, null, 2) + '\n', 'utf8');
  const tmpName = 'catalog.pending.json';
  // 先上传临时名，再删旧附件并把新附件改名为 catalog.json，避免上传失败时丢失旧目录。
  const upRes = await fetch(`https://uploads.github.com/repos/${REPO}/releases/${release.id}/assets?name=${tmpName}`, { method: 'POST', headers: { ...apiHeaders(), 'Content-Type': 'application/json', 'Content-Length': String(buf.length) }, body: buf });
  if (!upRes.ok) throw new Error('上传 catalog.pending.json 失败：HTTP ' + upRes.status + ' ' + (await upRes.text()).slice(0, 300));
  const pending = await upRes.json();
  const delRes = await fetch(`https://api.github.com/repos/${REPO}/releases/assets/${oldAsset.id}`, { method: 'DELETE', headers: apiHeaders() });
  if (!delRes.ok && delRes.status !== 404) throw new Error('删除旧 catalog.json 失败：HTTP ' + delRes.status);
  const renameRes = await fetch(`https://api.github.com/repos/${REPO}/releases/assets/${pending.id}`, { method: 'PATCH', headers: { ...apiHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'catalog.json', label: '导航站/修改器仓库远程目录' }) });
  if (!renameRes.ok) throw new Error('重命名新 catalog.json 失败：HTTP ' + renameRes.status + ' ' + (await renameRes.text()).slice(0, 300));
  log(`published catalog ${catalog.catalogVersion}: ${changes.length} change(s), ${warnings.length} warning(s)`);
  for (const c of changes) log('  CHANGE', c);
}

main().catch(e => { console.error('update-catalog failed:', e.message || e); process.exit(1); });
