// WorkBuddy 原生面板（dsh-go / iOS）。
//
// 一个主面板 + 一个设置面板，覆盖五件事：
//   1. 账号池：列出 accounts/cn 下全部账号，显示各自积分/签到/成长，一键切换当前号；
//   2. 积分：只读积分包与汇总（本期额度优先，跟官方总数对得上）；
//   3. 每日签到：当前号手动签到，或池内逐号自动签到（一天一次，已签不重复领）；
//   4. 成长奖励：读连签档位，兑换上游标记为可领的那几档；
//   5. 登录续期：凭据到期前自动换一次 accessToken 并写回自己的账号文件。
//
// iOS 进程层约束：不起任何子进程，也不碰线程池；零 npm 依赖，只 import node: 内置模块；
// 只读别人的凭据，只写 accounts/cn/active.json、账号自己的 <hash>.json（续期时）
// 和本插件自己的 settings.json。token 不进视图、不进日志、不进 toast。

import { readdir, readFile, writeFile, rename, mkdir, unlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

export const name = 'local-workbuddy-native';

const CN_BILLING_BASE = 'https://www.codebuddy.cn';
const CN_CHAT_BASE = 'https://copilot.tencent.com';
const GLOBAL_BASE = 'https://www.workbuddy.ai';
const REALMS = ['cn', 'global'];
const REALM_LABEL = { cn: '国内', global: '国际' };

const CREDITS_PATH = '/v2/billing/meter/get-user-resource';
const CHECKIN_STATUS_PATHS = ['/v2/billing/meter/checkin-activity-status', '/billing/meter/checkin-activity-status'];
const CHECKIN_PATHS = ['/v2/billing/meter/daily-checkin', '/billing/meter/daily-checkin'];
const GROWTH_STREAK_PATHS = ['/v2/activity/growth/streak', '/activity/growth/streak'];
const GROWTH_HEATMAP_PATHS = ['/v2/activity/growth/heatmap', '/activity/growth/heatmap'];
const GROWTH_REDEEM_PATHS = ['/v2/activity/growth/redeem', '/activity/growth/redeem'];
const REFRESH_PATH = '/v2/plugin/auth/token/refresh';

const TIMEOUT_MS = 12_000;
const CREDITS_TTL_MS = 5 * 60_000;
const TICK_MS = 5 * 60_000;
const AUTO_TICK_MS = 30 * 60_000;
const REFRESH_MARGIN_MS = 5 * 86400_000;
const BATCH_GAP_MS = 600;
const CLIENT_UA = 'WorkBuddy/5.25.1';
const CLIENT_VERSION = '2.63.2';
const ACCOUNT_FILE_RE = /^[A-Za-z0-9_-]{4,64}\.json$/;
const HASH_RE = /^[0-9a-f]{16}$/;

// ── 路径 ────────────────────────────────────────────────────────────────

const dshHome = () => process.env.DSH_HOME || join(homedir(), '.dsh');
/** profile 不写死：手机上常是别的名字，DSH_PROFILE_DIR 优先。 */
const connectDir = () => {
  const explicit = process.env.DSH_PROFILE_DIR;
  if (typeof explicit === 'string' && explicit.trim() !== '') {
    return join(explicit.trim(), '.dsh-workbuddy-connect');
  }
  return join(dshHome(), 'profiles', process.env.DSH_PROFILE || 'web', '.dsh-workbuddy-connect');
};
const accountsDir = (realm) => join(connectDir(), 'accounts', realm);
const pointerPath = (realm) => join(accountsDir(realm), 'active.json');
const settingsPath = () => join(dshHome(), 'dsh-go', 'local-workbuddy-native', 'settings.json');
const legacyCredentialPaths = () => [
  join(connectDir(), '.workbuddy-auth.json'),
  join(connectDir(), 'state', '.workbuddy-auth.json'),
  join(dshHome(), '.dsh-workbuddy-connect', '.workbuddy-auth.json'),
];

// ── 小工具 ──────────────────────────────────────────────────────────────

const num = (value) => {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const precise = (entry, preciseKey, plainKey) => {
  const value = entry?.[`${preciseKey}Precise`];
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  const plain = Number(entry?.[plainKey ?? preciseKey]);
  return Number.isFinite(plain) ? plain : 0;
};

function credits(value) {
  const n = Math.round(num(value) * 100) / 100;
  return n % 1 === 0 ? String(n) : n.toFixed(2);
}

const clockText = (nowMs = Date.now()) => new Date(nowMs + 8 * 3600_000).toISOString().slice(11, 16);
const dayText = (nowMs = Date.now()) => new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);

function dateOf(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const ms = Number(value);
  if (Number.isFinite(ms) && ms > 1e11) return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
  return '';
}

const clip = (text, limit) => {
  const s = String(text ?? '');
  return s.length <= limit ? s : `${s.slice(0, Math.max(0, limit - 1))}…`;
};

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return undefined;
  }
}

async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  try {
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

// ── 账号与登录态 ────────────────────────────────────────────────────────

const realmOf = (credential) => {
  const marker = (value) => {
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (text === 'cn' || text === 'china') return 'cn';
    if (text === 'global' || text === 'intl' || text === 'international' || text === 'oversea') return 'global';
    return '';
  };
  const fromRegion = marker(credential?.region);
  if (fromRegion !== '') return fromRegion;
  const fromRealm = marker(credential?.auth?.realm);
  if (fromRealm !== '') return fromRealm;
  const domain = String(credential?.auth?.domain ?? '').trim().toLowerCase();
  if (domain === '') return 'cn';
  if (domain.endsWith('codebuddy.cn')) return 'cn';
  if (domain.endsWith('workbuddy.ai')) return 'global';
  return 'other';
};

const expiresAtMsOf = (credential) => {
  const raw = Number(credential?.auth?.expiresAt);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return raw > 1e12 ? raw : raw * 1000;
};

const isExpired = (credential) => {
  const at = expiresAtMsOf(credential);
  return at > 0 && Date.now() > at - 60_000;
};

const nicknameOf = (credential, fallback) => {
  const nick = typeof credential?.account?.nickname === 'string' ? credential.account.nickname.trim() : '';
  return nick !== '' ? nick : fallback;
};

async function loadAccounts() {
  const accounts = [];
  let sawOther = false;

  // 国内版与国际版各自一套目录，各自一个 active.json 指针。
  for (const realm of REALMS) {
    const dir = accountsDir(realm);
    let files = [];
    try {
      files = await readdir(dir);
    } catch {
      files = [];
    }
    const pointer = await readJson(pointerPath(realm));
    const pointerHash = typeof pointer?.uidHash === 'string' ? pointer.uidHash : '';

    for (const file of files.sort()) {
      if (!ACCOUNT_FILE_RE.test(file) || file === 'active.json') continue;
      const hash = file.slice(0, -'.json'.length);
      const path = join(dir, file);
      const credential = await readJson(path);
      if (!credential || typeof credential !== 'object') continue;
      const ownRealm = realmOf(credential);
      if (ownRealm !== realm) {
        // 放错目录的不认；未知区域单独记一笔，用来提示。
        if (ownRealm === 'other') sawOther = true;
        continue;
      }
      if (typeof credential?.auth?.accessToken !== 'string' || credential.auth.accessToken === '') continue;
      accounts.push({
        key: `${realm}:${hash}`,
        realm,
        hash,
        path,
        nickname: nicknameOf(credential, `账号 ${hash.slice(0, 6)}`),
        active: hash === pointerHash,
        credential,
        canSwitch: HASH_RE.test(hash),
      });
    }
  }

  if (accounts.length > 0) {
    // 每个区域各自兜一个「当前号」，免得一个区域的指针丢了就全没了。
    for (const realm of REALMS) {
      const group = accounts.filter((item) => item.realm === realm);
      if (group.length > 0 && !group.some((item) => item.active)) group[0].active = true;
    }
    return { accounts, multi: accounts.length > 1, sawOther };
  }

  for (const path of legacyCredentialPaths()) {
    const credential = await readJson(path);
    if (!credential) continue;
    if (typeof credential?.auth?.accessToken !== 'string' || credential.auth.accessToken === '') continue;
    const realm = realmOf(credential);
    if (realm === 'other') {
      sawOther = true;
      continue;
    }
    return {
      accounts: [{
        key: `${realm}:current`,
        realm,
        hash: 'current',
        path,
        nickname: nicknameOf(credential, '当前账号'),
        active: true,
        credential,
        canSwitch: false,
      }],
      multi: false,
      sawOther,
    };
  }

  return { accounts: [], multi: false, sawOther };
}

// ── 请求 ────────────────────────────────────────────────────────────────

class FriendlyError extends Error {}

// 国际版和国内版只是 base 不同，路径一样。
const billBase = (credential) => (realmOf(credential) === 'global' ? GLOBAL_BASE : CN_BILLING_BASE);
const chatBase = (credential) => (realmOf(credential) === 'global' ? GLOBAL_BASE : CN_CHAT_BASE);
/** 写死默认值会带错域：国际号 auth.domain 为空时也得给 workbuddy.ai。 */
const domainOf = (credential) => {
  const domain = typeof credential?.auth?.domain === 'string' ? credential.auth.domain.trim() : '';
  if (domain !== '') return domain;
  return realmOf(credential) === 'global' ? 'www.workbuddy.ai' : 'www.codebuddy.cn';
};
const langOf = (credential) => (realmOf(credential) === 'global' ? 'en-US' : 'zh-CN');

function stableId(uid, purpose) {
  const hex = createHash('sha256').update(`wb2a:${purpose}:${uid}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function headersOf(credential) {
  const token = credential?.auth?.accessToken ?? '';
  const uid = typeof credential?.account?.uid === 'string' ? credential.account.uid : '';
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': CLIENT_UA,
    'X-Requested-With': 'XMLHttpRequest',
    'X-CodeBuddy-Request': '1',
    'Accept-Language': langOf(credential),
    Origin: billBase(credential),
    Referer: `${billBase(credential)}/`,
    'X-Domain': domainOf(credential),
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Version': CLIENT_VERSION,
    'X-Product': 'SaaS',
  };
  if (token !== '') headers.Authorization = `Bearer ${token}`;
  if (uid !== '') {
    headers['X-User-Id'] = uid;
    headers['X-Machine-ID'] = stableId(uid, 'machine');
    headers['X-Session-ID'] = stableId(uid, 'session');
  }
  const enterpriseId = credential?.account?.enterpriseId;
  if (typeof enterpriseId === 'string' && enterpriseId !== '') {
    headers['X-Enterprise-Id'] = enterpriseId;
    headers['X-Tenant-Id'] = enterpriseId;
  }
  return headers;
}

function refreshHeadersOf(credential) {
  const refreshToken = typeof credential?.auth?.refreshToken === 'string' ? credential.auth.refreshToken : '';
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': CLIENT_UA,
    'X-Requested-With': 'XMLHttpRequest',
    'X-CodeBuddy-Request': '1',
    'Accept-Language': langOf(credential),
    Origin: chatBase(credential),
    Referer: `${chatBase(credential)}/`,
    'X-Domain': domainOf(credential),
    'X-Refresh-Token': refreshToken,
    'X-Auth-Refresh-Source': 'workbuddy',
    ...typeof credential?.account?.enterpriseId === 'string' && credential.account.enterpriseId !== ''
      ? { 'X-Enterprise-Id': credential.account.enterpriseId }
      : {},
  };
}

/** 一次 HTTP 往返：HTTP 非 2xx 也解析 body，业务码交给调用方判断。 */
async function request(url, { method = 'POST', headers, body = '{}', signal } = {}) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, TIMEOUT_MS);
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener?.('abort', onAbort);
  try {
    const response = await fetch(url, { method, headers, body: method === 'GET' ? undefined : body, signal: controller.signal });
    const text = await response.text();
    let doc;
    try {
      doc = text === '' ? undefined : JSON.parse(text);
    } catch {
      doc = undefined;
    }
    return { status: response.status, ok: response.ok, doc };
  } catch {
    if (signal?.aborted) throw new FriendlyError('已取消');
    if (timedOut) throw new FriendlyError('请求超时，请稍后再试');
    throw new FriendlyError('网络连接失败');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

const statusMessage = (status, what) => {
  if (status === 401 || status === 403) return '登录已过期，请重新打开 WorkBuddy 登录';
  if (status === 429) return '请求过于频繁，稍后再试';
  return `${what}失败（HTTP ${status}）`;
};

const envelopeError = (doc, what, status) => {
  const msg = typeof doc?.msg === 'string' ? doc.msg.trim() : '';
  if (typeof doc?.code === 'number' && doc.code !== 0) {
    return new FriendlyError(msg !== '' ? `${what}失败：${clip(msg, 20)}` : `${what}失败（code ${doc.code}）`);
  }
  return new FriendlyError(statusMessage(status, what));
};

// ── 积分 ────────────────────────────────────────────────────────────────

function packMetrics(entry) {
  const hasCycleSize = entry?.CycleCapacitySize !== undefined || entry?.CycleCapacitySizePrecise !== undefined;
  const hasCycleUsed = entry?.CycleCapacityUsed !== undefined || entry?.CycleCapacityUsedPrecise !== undefined;
  const hasCycleRemain = entry?.CycleCapacityRemain !== undefined || entry?.CycleCapacityRemainPrecise !== undefined;
  return {
    size: hasCycleSize ? precise(entry, 'CycleCapacitySize') : precise(entry, 'CapacitySize'),
    used: hasCycleUsed ? precise(entry, 'CycleCapacityUsed') : precise(entry, 'CapacityUsed'),
    remain: Math.max(0, hasCycleRemain ? precise(entry, 'CycleCapacityRemain') : precise(entry, 'CapacityRemain')),
  };
}

function packRows(list) {
  const rows = [];
  for (const entry of Array.isArray(list) ? list : []) {
    if (!entry || typeof entry !== 'object') continue;
    const m = packMetrics(entry);
    if (m.size === 0 && m.remain === 0 && m.used === 0) continue;
    const packName = [entry.PackageName, entry.DealName, entry.ProductName]
      .find((v) => typeof v === 'string' && v.trim() !== '') ?? '积分包';
    // 实测：ExpiredTime 常为空，周期包的到期时间在 CycleEndTime。
    const endAt = dateOf(entry.ExpiredTime) || dateOf(entry.PackageEndTime) || dateOf(entry.CycleEndTime);
    const progress = m.size > 0 ? Math.max(0, Math.min(100, Math.round((m.remain / m.size) * 100))) : 0;
    rows.push({ name: packName, size: m.size, used: m.used, remain: m.remain, progress, endAt });
  }
  rows.sort((a, b) => b.remain - a.remain || b.size - a.size);
  return rows;
}

async function fetchCredits(credential, signal) {
  const response = await request(`${billBase(credential)}${CREDITS_PATH}`, { headers: headersOf(credential), signal });
  if (response.status === 429) throw new FriendlyError('请求过于频繁，稍后再试');
  if (response.status === 401 || response.status === 403) throw new FriendlyError('登录已过期，请重新打开 WorkBuddy 登录');
  if (!response.ok) throw new FriendlyError(statusMessage(response.status, '积分查询'));
  const envelope = response.doc;
  if (!envelope || typeof envelope !== 'object') throw new FriendlyError('积分查询失败（返回异常）');
  if (envelope.code !== 0) throw envelopeError(envelope, '积分查询', response.status);
  const data = envelope.data ?? {};
  const flat = Array.isArray(data.Accounts) ? data.Accounts : Array.isArray(data.accounts) ? data.accounts : undefined;
  const nested = data.Response?.Data ?? {};
  const nestedList = Array.isArray(nested.Accounts)
    ? nested.Accounts
    : Array.isArray(nested.accounts) ? nested.accounts : undefined;
  const list = nestedList ?? flat;
  if (list === undefined) throw new FriendlyError('积分数据不完整，请稍后刷新');
  const packs = packRows(list);
  return {
    packs,
    remain: packs.reduce((sum, p) => sum + p.remain, 0),
    used: packs.reduce((sum, p) => sum + p.used, 0),
    total: packs.reduce((sum, p) => sum + Math.max(p.size, p.used + p.remain), 0),
  };
}

// ── 签到 ────────────────────────────────────────────────────────────────

const NO_CAMPAIGN_RE = /未开启|已过期|no.?campaign|not.?active|inactive/i;

async function fetchCheckInStatus(credential, signal) {
  let lastStatus = 0;
  for (const path of CHECKIN_STATUS_PATHS) {
    const response = await request(`${billBase(credential)}${path}`, { headers: headersOf(credential), signal });
    lastStatus = response.status;
    if (response.status === 401 || response.status === 403) throw new FriendlyError('登录已过期，请重新打开 WorkBuddy 登录');
    if (!response.ok && response.status !== 404 && response.status !== 405) {
      throw new FriendlyError(statusMessage(response.status, '签到状态查询'));
    }
    if (response.doc === undefined) {
      if (response.ok) throw new FriendlyError('签到状态查询失败（返回异常）');
      continue;
    }
    if (response.doc.code !== 0) {
      if (response.status === 404 || response.status === 405) continue;
      throw new FriendlyError(`签到状态查询失败（code ${response.doc.code}）`);
    }
    const data = response.doc.data ?? {};
    return {
      active: data.active === true,
      claimed: data.today_checked_in === true,
      streakDays: num(data.streak_days),
      dailyCredit: num(data.daily_credit),
      todayCredit: num(data.today_credit),
      theme: typeof data.theme_name === 'string' ? data.theme_name : '',
    };
  }
  throw new FriendlyError(`签到状态查询失败（HTTP ${lastStatus}）`);
}

async function submitCheckIn(credential, signal) {
  let lastStatus = 0;
  for (const path of CHECKIN_PATHS) {
    const response = await request(`${billBase(credential)}${path}`, { headers: headersOf(credential), signal });
    lastStatus = response.status;
    if (response.status === 401 || response.status === 403) throw new FriendlyError('登录已过期，请重新打开 WorkBuddy 登录');
    if (response.doc === undefined) {
      if (response.status === 404 || response.status === 405) continue;
      throw new FriendlyError(statusMessage(response.status, '签到'));
    }
    const code = response.doc.code;
    if (code === 0) return { status: 'claimed', amount: num(response.doc.data?.credit) };
    if (code === 10001) {
      const msg = typeof response.doc.msg === 'string' ? response.doc.msg : '';
      return NO_CAMPAIGN_RE.test(msg)
        ? { status: 'no-campaign', amount: 0 }
        : { status: 'already-claimed', amount: 0 };
    }
    if (response.status === 404 || response.status === 405) continue;
    throw new FriendlyError(`签到失败（HTTP ${response.status}，code ${code}）`);
  }
  throw new FriendlyError(`签到失败（HTTP ${lastStatus}）`);
}

// ── 成长奖励（连签档位）─────────────────────────────────────────────────

async function readGrowth(credential, paths, signal) {
  let lastStatus = 0;
  for (const path of paths) {
    const response = await request(`${billBase(credential)}${path}`, { method: 'GET', headers: headersOf(credential), signal });
    lastStatus = response.status;
    if (response.status === 401 || response.status === 403) throw new FriendlyError('登录已过期，请重新打开 WorkBuddy 登录');
    if (response.status === 404) continue;
    if (!response.ok) throw new FriendlyError(statusMessage(response.status, '成长奖励查询'));
    if (!response.doc || response.doc.code !== 0) continue;
    return response.doc.data ?? {};
  }
  throw new FriendlyError(`成长奖励查询失败（HTTP ${lastStatus}）`);
}

async function fetchGrowth(credential, signal) {
  const data = await readGrowth(credential, GROWTH_STREAK_PATHS, signal);
  const streak = data.streak && typeof data.streak === 'object' ? data.streak : {};
  const redemption = data.redemption_status && typeof data.redemption_status === 'object' ? data.redemption_status : {};
  const available = [];
  // 实测状态值是 available / locked；上游换个词（claimable、unlocked）也别漏领。
  const CLAIMABLE = new Set(['available', 'claimable', 'unlocked']);
  for (const tier of ['7d', '14d', '28d']) {
    const status = String(redemption[`tier_${tier}_status`] ?? '').toLowerCase();
    if (CLAIMABLE.has(status)) available.push(tier);
  }
  const tiers = Array.isArray(redemption.tiers) ? redemption.tiers : [];
  const creditOf = (tier) => num(tiers.find((row) => row?.tier === tier)?.credit);
  return {
    days: num(streak.days),
    nextTier: typeof streak.next_tier === 'string' ? streak.next_tier : '',
    nextTierRemaining: num(streak.next_tier_remaining),
    available,
    creditText: available.map((tier) => `${tier} +${credits(creditOf(tier))}`).join(' · '),
  };
}

async function redeemGrowth(credential, tier, signal) {
  let lastStatus = 0;
  for (const path of GROWTH_REDEEM_PATHS) {
    const response = await request(`${billBase(credential)}${path}`, {
      headers: headersOf(credential),
      body: JSON.stringify({ tier, client_token: randomUUID() }),
      signal,
    });
    lastStatus = response.status;
    if (response.status === 401 || response.status === 403) throw new FriendlyError('登录已过期，请重新打开 WorkBuddy 登录');
    if (response.doc === undefined) {
      if (response.status === 404 || response.status === 405) continue;
      throw new FriendlyError(statusMessage(response.status, '成长奖励领取'));
    }
    const code = response.doc.code;
    if (code === 0) {
      const data = response.doc.data ?? {};
      return { credit: num(data.credit_granted) || num(data.credit), already: data.already_claimed === true };
    }
    if (response.status === 404 || response.status === 405) continue;
    throw envelopeError(response.doc, '成长奖励领取', response.status);
  }
  throw new FriendlyError(`成长奖励领取失败（HTTP ${lastStatus}）`);
}

async function fetchHeatmap(credential, signal) {
  const data = await readGrowth(credential, GROWTH_HEATMAP_PATHS, signal);
  const today = data.today && typeof data.today === 'object' ? data.today : {};
  return {
    isActive: today.is_active === true,
    score: num(today.score),
    statusText: typeof today.status_text === 'string' ? today.status_text : '',
  };
}

// ── 登录续期 ────────────────────────────────────────────────────────────

async function refreshCredential(credential, signal) {
  const refreshToken = credential?.auth?.refreshToken;
  if (typeof refreshToken !== 'string' || refreshToken === '') {
    throw new FriendlyError('没有可用的刷新凭据，请重新登录');
  }
  const response = await request(`${chatBase(credential)}${REFRESH_PATH}`, { headers: refreshHeadersOf(credential), signal });
  if (response.status === 401 || response.status === 403) throw new FriendlyError('刷新凭据已失效，请重新登录');
  if (!response.ok || !response.doc || response.doc.code !== 0) {
    throw new FriendlyError('登录续期失败，请稍后再试');
  }
  const data = response.doc.data ?? {};
  const accessToken = typeof data.accessToken === 'string' ? data.accessToken : '';
  if (accessToken === '') throw new FriendlyError('登录续期失败，请重新登录');
  return {
    accessToken,
    refreshToken: typeof data.refreshToken === 'string' && data.refreshToken !== '' ? data.refreshToken : refreshToken,
    expiresInSec: num(data.expiresIn),
    refreshExpiresInSec: num(data.refreshExpiresIn),
    domain: typeof data.domain === 'string' && data.domain !== '' ? data.domain : '',
  };
}

/**
 * 续期结果只留在内存里，不写回账号文件。
 *
 * 为什么不落盘：`@sixzjd/dsh-workbuddy-connect` 自己的 CredentialStore 也会刷同一个
 * `<uidHash>.json`，两边同时写会互相覆盖，甚至把对方刚刷出来的 refreshToken 作废。
 * 内存里换掉 token 就够这次会话继续用；重启后它自己会再刷一遍。
 */
function applyRefresh(account, outcome) {
  const auth = { ...(account.credential?.auth ?? {}) };
  auth.accessToken = outcome.accessToken;
  auth.refreshToken = outcome.refreshToken;
  if (outcome.expiresInSec > 0) auth.expiresAt = Math.floor(Date.now() / 1000) + outcome.expiresInSec;
  if (outcome.refreshExpiresInSec > 0) auth.refreshExpiresAt = Math.floor(Date.now() / 1000) + outcome.refreshExpiresInSec;
  if (outcome.domain !== '') auth.domain = outcome.domain;
  account.credential = { ...account.credential, auth };
}

// ── 设置文件 ────────────────────────────────────────────────────────────

const DEFAULT_SETTINGS = {
  autoCheckIn: false,
  autoRedeemGrowth: false,
  autoRefreshLogin: false,
  pool: {},
  done: {},
  focus: '',
};

function normalizeSettings(doc) {
  const pool = doc?.pool && typeof doc.pool === 'object' && !Array.isArray(doc.pool) ? { ...doc.pool } : {};
  const done = {};
  for (const cap of ['checkin', 'growth']) {
    const raw = doc?.done?.[cap];
    done[cap] = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  }
  return {
    autoCheckIn: doc?.autoCheckIn === true,
    autoRedeemGrowth: doc?.autoRedeemGrowth === true,
    autoRefreshLogin: doc?.autoRefreshLogin === true,
    pool,
    done,
    focus: typeof doc?.focus === 'string' ? doc.focus : '',
  };
}

const readSettings = async () => normalizeSettings(await readJson(settingsPath()));

async function patchSettings(patch) {
  const current = await readSettings();
  const next = { version: 2, ...current, ...patch };
  await writeJsonAtomic(settingsPath(), next);
  return normalizeSettings(next);
}

// ── 面板 ────────────────────────────────────────────────────────────────

const EMPTY_PACKS = [];

export function apply(ctx) {
  let disposed = false;
  let loading = true;
  let accounts = [];
  let settings = { ...DEFAULT_SETTINGS };
  let sawOther = false;
  let busy = false;

  /** 每个版本一套独立状态：账号、积分、签到、成长互不影响。 */
  const realms = new Map();
  const creditsCache = new Map();
  /** 今天已经确认签到成功的号（含从上游状态里读到的），只活在内存里。 */
  const checkinSeen = new Set();

  let inflight = null;
  const listeners = new Set();
  const timers = [];

  const blankCheckIn = () => ({ active: false, claimed: false, streakDays: 0, dailyCredit: 0, todayCredit: 0, error: '' });
  const blankGrowth = () => ({ days: 0, nextTier: '', nextTierRemaining: 0, available: [], creditText: '', error: '' });
  const blankRealm = (realm) => ({
    realm,
    key: '',
    nickname: '',
    packs: EMPTY_PACKS,
    remain: 0,
    used: 0,
    total: 0,
    hasSnapshot: false,
    checkin: blankCheckIn(),
    growth: blankGrowth(),
    error: '',
    updatedAt: '',
  });

  const stateOf = (realm) => {
    if (!realms.has(realm)) realms.set(realm, blankRealm(realm));
    return realms.get(realm);
  };

  const notify = () => {
    if (disposed) return;
    for (const push of listeners) {
      try {
        push();
      } catch {
        /* 单个订阅失败不影响其它订阅 */
      }
    }
  };

  const groupOf = (realm) => accounts.filter((item) => item.realm === realm);
  const inPool = (item) => settings.pool[item.key] !== false;
  const poolAccounts = () => accounts.filter(inPool);
  const doneToday = (cap, key) => settings.done[cap]?.[key] === dayText();
  const checkinDone = (key) => doneToday('checkin', key) || checkinSeen.has(`${key}:${dayText()}`);
  const seeCheckin = (key) => checkinSeen.add(`${key}:${dayText()}`);

  /** 这个版本里选中的号：上次焦点 → 该区指针 → 第一个。 */
  const currentOf = (realm) => {
    const group = groupOf(realm);
    return group.find((item) => item.key === settings.focus) ?? group.find((item) => item.active) ?? group[0];
  };

  async function markDone(cap, key) {
    const done = { ...settings.done, [cap]: { ...(settings.done[cap] ?? {}), [key]: dayText() } };
    settings = { ...settings, done };
    await patchSettings({ done }).catch(() => {});
  }

  function checkInLabel(state) {
    if (loading) return '正在读取…';
    if (state.key === '') return '这个版本还没有账号';
    if (state.error !== '') return state.error;
    if (state.checkin.error !== '') return state.checkin.error;
    if (!state.checkin.active) return '当前没有签到活动';
    if (state.checkin.claimed) {
      const gained = state.checkin.todayCredit > 0 ? ` · 今日 +${credits(state.checkin.todayCredit)}` : '';
      return `今日已签到 · 连续 ${state.checkin.streakDays} 天${gained}`;
    }
    return `今日未签到 · 连续 ${state.checkin.streakDays} 天 · 每日 ${credits(state.checkin.dailyCredit)} 积分`;
  }

  function growthLabel(state) {
    if (state.key === '' || state.error !== '') return '';
    if (state.growth.error !== '') return state.growth.error;
    if (state.growth.available.length > 0) {
      return `连签 ${state.growth.days} 天 · 可领 ${state.growth.available.join('、')}（${state.growth.creditText}）`;
    }
    if (state.growth.nextTier !== '') {
      return `连签 ${state.growth.days} 天 · 下一档 ${state.growth.nextTier} 还差 ${state.growth.nextTierRemaining} 天`;
    }
    return `连签 ${state.growth.days} 天`;
  }

  function buildRealmData(realm) {
    const state = stateOf(realm);
    const signedIn = state.key !== '';
    const showCredits = signedIn && state.hasSnapshot;

    const packItems = state.packs.slice(0, 12).map((pack) => ({
      title: pack.name,
      subtitle: pack.endAt === ''
        ? `剩 ${credits(pack.remain)} / ${credits(pack.size)}`
        : `剩 ${credits(pack.remain)} / ${credits(pack.size)} · ${pack.endAt} 到期`,
      trailing: credits(pack.remain),
      icon: 'coin',
      tone: pack.remain <= 0 ? 'muted' : pack.progress <= 20 ? 'warn' : 'good',
    }));

    const group = groupOf(realm);
    const rows = group.map((item) => {
      const on = item.key === state.key;
      const marks = [];
      if (checkinDone(item.key)) marks.push('已签');
      else if (inPool(item)) marks.push('待签');
      if (doneToday('growth', item.key)) marks.push('已领奖');
      if (settings.pool[item.key] === false) marks.push('未入池');
      return {
        title: item.nickname,
        subtitle: marks.length > 0 ? marks.join(' · ') : '池内账号',
        trailing: on ? '当前' : '切换',
        icon: 'account',
        tone: on ? 'good' : 'muted',
        action: item.canSwitch && !on ? { id: 'switch', args: { key: item.key } } : undefined,
      };
    });

    const pool = group.filter(inPool);
    const doneCheckin = pool.filter((item) => checkinDone(item.key)).length;
    const doneGrowth = pool.filter((item) => doneToday('growth', item.key)).length;

    let note = state.error !== '' ? state.error : '数字来自 WorkBuddy 真实接口，只读查询';
    if (!signedIn) {
      note = state.error !== ''
        ? state.error
        : loading ? '正在读取这个版本的账号…' : `还没有登录${REALM_LABEL[realm]}版。先在 WorkBuddy 里登录一次，再回来刷新。`;
    }

    return {
      realmLabel: REALM_LABEL[realm],
      signedIn,
      nickname: signedIn ? state.nickname : '',
      remain: showCredits ? credits(state.remain) : '—',
      used: showCredits ? credits(state.used) : '—',
      total: showCredits ? credits(state.total) : '—',
      remainTone: !showCredits ? 'muted' : state.error !== '' || state.remain <= 0 ? 'warn' : 'good',
      packs: packItems,
      packCount: state.packs.length,
      checkInLabel: checkInLabel(state),
      checkInTone: !signedIn || state.error !== '' ? 'muted' : state.checkin.claimed ? 'good' : state.checkin.active ? 'info' : 'muted',
      growthLabel: growthLabel(state),
      poolLabel: signedIn
        ? `本区 ${group.length} 个号 · 今日签到 ${doneCheckin}/${pool.length} · 成长奖励 ${doneGrowth}/${pool.length}`
        : '',
      accountHeading: group.length > 1 ? '本区账号' : '',
      accountRows: rows,
      updatedAt: state.updatedAt === '' ? '' : `${state.updatedAt} 更新 · 每 5 分钟自动刷新`,
      error: state.error,
      errorNote: note,
      errorTone: state.error === '' && signedIn ? 'info' : 'warn',
    };
  }

  function buildSettingsData() {
    const toggle = (on) => (on ? '开' : '关');
    const rows = [
      {
        title: '每天自动签到',
        subtitle: '两个版本的池内账号一天各领一次；已签到的不重复领，重启不多领',
        trailing: toggle(settings.autoCheckIn),
        icon: 'check',
        tone: settings.autoCheckIn ? 'good' : 'muted',
        action: { id: 'toggle', args: { name: 'auto-checkin' } },
      },
      {
        title: '自动兑换成长奖励',
        subtitle: '只领上游标记为可领的连签档位，已锁定档位跳过',
        trailing: toggle(settings.autoRedeemGrowth),
        icon: 'star',
        tone: settings.autoRedeemGrowth ? 'good' : 'muted',
        action: { id: 'toggle', args: { name: 'auto-growth' } },
      },
      {
        title: '自动刷新即将过期的登录',
        subtitle: '距到期不足 5 天时在内存里换一次 accessToken；不碰 0.3.16 的账号文件',
        trailing: toggle(settings.autoRefreshLogin),
        icon: 'refresh',
        tone: settings.autoRefreshLogin ? 'good' : 'muted',
        action: { id: 'toggle', args: { name: 'auto-refresh' } },
      },
    ];
    for (const item of accounts) {
      const on = inPool(item);
      rows.push({
        title: item.nickname,
        subtitle: `${REALM_LABEL[item.realm]}版 · ${on ? '参与池内自动任务' : '已移出池，只在你手动点时才用'}`,
        trailing: on ? '参与' : '停用',
        icon: 'account',
        tone: on ? 'good' : 'muted',
        action: { id: 'toggle', args: { name: `pool:${item.key}` } },
      });
    }
    const summary = REALMS
      .map((realm) => `${REALM_LABEL[realm]} ${groupOf(realm).length} 个号`)
      .join(' · ');
    return {
      rows,
      note: `${summary}。开关对两个版本一起生效，但连签、积分各算各的；「今日活跃」不在这里造假，正常聊一句就会点亮。`,
    };
  }

  /** 只刷一个版本：账号 → 积分 → 签到/成长。 */
  async function loadRealm(realm, { force = false, withCheckIn = true, withGrowth = true, signal } = {}) {
    if (disposed) return;
    const state = stateOf(realm);
    const current = currentOf(realm);
    if (!current) {
      Object.assign(state, blankRealm(realm));
      notify();
      return;
    }

    state.key = current.key;
    state.nickname = current.nickname;

    const credential = current.credential;
    if (isExpired(credential)) {
      state.error = '登录已过期，请重新打开 WorkBuddy 登录';
      state.hasSnapshot = false;
      state.packs = EMPTY_PACKS;
      state.updatedAt = '';
      state.checkin = blankCheckIn();
      state.growth = blankGrowth();
      notify();
      return;
    }

    const cached = creditsCache.get(realm);
    const cacheFresh = !force
      && cached !== undefined
      && cached.key === current.key
      && Date.now() - cached.at < CREDITS_TTL_MS;
    if (cacheFresh) {
      ({ packs: state.packs, remain: state.remain, used: state.used, total: state.total } = cached.data);
      state.hasSnapshot = true;
      state.error = '';
    } else {
      try {
        const snapshot = await fetchCredits(credential, signal);
        creditsCache.set(realm, { key: current.key, at: Date.now(), data: snapshot });
        ({ packs: state.packs, remain: state.remain, used: state.used, total: state.total } = snapshot);
        state.hasSnapshot = true;
        state.error = '';
        state.updatedAt = clockText();
      } catch (error) {
        state.error = error instanceof FriendlyError ? error.message : '积分查询失败，请稍后重试';
        if (cached !== undefined && cached.key === current.key) {
          ({ packs: state.packs, remain: state.remain, used: state.used, total: state.total } = cached.data);
          state.hasSnapshot = true;
        } else {
          state.packs = EMPTY_PACKS;
          state.remain = 0;
          state.used = 0;
          state.total = 0;
          state.hasSnapshot = false;
          state.updatedAt = '';
        }
      }
    }
    notify();

    if (!withCheckIn || state.error !== '' || disposed) return;
    try {
      state.checkin = { ...(await fetchCheckInStatus(credential, signal)), error: '' };
      if (state.checkin.claimed) seeCheckin(current.key);
    } catch (error) {
      state.checkin = { ...blankCheckIn(), error: error instanceof FriendlyError ? error.message : '签到状态查询失败' };
    }
    notify();
    if (!withGrowth) return;
    try {
      state.growth = { ...(await fetchGrowth(credential, signal)), error: '' };
    } catch (error) {
      state.growth = { ...blankGrowth(), error: error instanceof FriendlyError ? error.message : '成长奖励查询失败' };
    }
    notify();
  }

  async function load({ force = false, withCheckIn = true, signal } = {}) {
    if (disposed) return;
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const found = await loadAccounts();
        settings = await readSettings();
        accounts = found.accounts;
        sawOther = found.sawOther;
        for (const realm of REALMS) {
          if (groupOf(realm).length === 0) {
            const state = stateOf(realm);
            Object.assign(state, blankRealm(realm));
            state.error = sawOther ? '这个版本不在支持范围（仅国内版与国际版）' : '';
          }
        }
        loading = false;
        notify();
        for (const realm of REALMS) {
          if (disposed) break;
          if (groupOf(realm).length === 0) continue;
          await loadRealm(realm, { force, withCheckIn, signal }).catch(() => {});
        }
      } finally {
        loading = false;
        inflight = null;
        notify();
      }
    })();
    return inflight;
  }

  /** 在某一个版本里手动签到。 */
  async function doCheckIn(realm) {
    if (busy) return { toast: '正在处理，请稍候' };
    const current = currentOf(realm);
    if (!current) return { toast: `${REALM_LABEL[realm]}版还没有账号` };
    const state = stateOf(realm);
    if (state.error !== '') return { toast: clip(state.error, 40) };
    if (state.checkin.error !== '') return { toast: clip(state.checkin.error, 40) };
    if (!state.checkin.active) return { toast: '当前没有签到活动' };
    if (state.checkin.claimed) return { toast: '今天已签到' };
    busy = true;
    notify();
    try {
      const result = await submitCheckIn(current.credential);
      if (result.status === 'claimed') {
        await markDone('checkin', current.key);
        seeCheckin(current.key);
        return { toast: result.amount > 0 ? `已签到，获得 ${credits(result.amount)} 积分` : '已签到', changed: true };
      }
      if (result.status === 'already-claimed') {
        await markDone('checkin', current.key);
        seeCheckin(current.key);
        return { toast: '今天已签到' };
      }
      return { toast: '当前没有签到活动' };
    } catch (error) {
      return { toast: clip(error instanceof FriendlyError ? error.message : '签到失败，请稍后再试', 40) };
    } finally {
      busy = false;
    }
  }

  /** 在某一个版本里领可领的成长档位。 */
  async function doRedeemGrowth(realm) {
    if (busy) return { toast: '正在处理，请稍候' };
    const current = currentOf(realm);
    if (!current) return { toast: `${REALM_LABEL[realm]}版还没有账号` };
    const state = stateOf(realm);
    if (state.error !== '') return { toast: clip(state.error, 40) };
    if (state.growth.available.length === 0) return { toast: '现在没有可领的档位' };
    busy = true;
    notify();
    let gained = 0;
    const done = [];
    try {
      for (const tier of state.growth.available) {
        try {
          const result = await redeemGrowth(current.credential, tier);
          gained += result.credit;
          done.push(tier);
        } catch {
          break;
        }
      }
      if (done.length > 0) await markDone('growth', current.key);
      return {
        toast: done.length === 0
          ? '领取失败，稍后再试'
          : gained > 0 ? `已领 ${done.join('、')}，获得 ${credits(gained)} 积分` : `已领 ${done.join('、')}`,
        changed: done.length > 0,
      };
    } finally {
      busy = false;
    }
  }

  /** 池内日常任务：两个版本的号一起跑，逐号串行，一天最多一次。 */
  async function runDailyTasks({ manual = false } = {}) {
    if (disposed || busy) return { toast: '正在处理，请稍候' };
    const pool = poolAccounts();
    if (pool.length === 0) return { toast: '账号池为空' };
    busy = true;
    notify();
    let checkinCount = 0;
    let growthCount = 0;
    let refreshCount = 0;
    try {
      for (const item of pool) {
        if (disposed) break;
        if (isExpired(item.credential)) continue;

        if (settings.autoRefreshLogin) {
          const at = expiresAtMsOf(item.credential);
          const due = at > 0 && at - Date.now() < REFRESH_MARGIN_MS;
          if (due) {
            try {
              applyRefresh(item, await refreshCredential(item.credential));
              refreshCount += 1;
            } catch {
              /* 续期失败留着下一轮，不打断别的账号 */
            }
            await wait(BATCH_GAP_MS);
          }
        }

        if (settings.autoCheckIn && !doneToday('checkin', item.key)) {
          try {
            const status = await fetchCheckInStatus(item.credential);
            if (status.active && !status.claimed) {
              const result = await submitCheckIn(item.credential);
              if (result.status === 'claimed' || result.status === 'already-claimed') {
                await markDone('checkin', item.key);
                seeCheckin(item.key);
                if (result.status === 'claimed') checkinCount += 1;
              }
            } else if (status.claimed) {
              await markDone('checkin', item.key);
              seeCheckin(item.key);
            }
          } catch {
            /* 单号失败不影响别的号 */
          }
          await wait(BATCH_GAP_MS);
        }

        if (settings.autoRedeemGrowth && !doneToday('growth', item.key)) {
          try {
            const streak = await fetchGrowth(item.credential);
            let granted = 0;
            for (const tier of streak.available) {
              try {
                await redeemGrowth(item.credential, tier);
                granted += 1;
              } catch {
                break;
              }
            }
            // 只有真领到了才记「今天做过」；没档位就留着，下一轮再看，免得面板谎报「已领奖」。
            if (granted > 0) {
              growthCount += granted;
              await markDone('growth', item.key);
            }
          } catch {
            /* 静默，下一轮再试 */
          }
          await wait(BATCH_GAP_MS);
        }
      }
    } finally {
      busy = false;
    }

    const parts = [];
    if (settings.autoCheckIn) parts.push(`签到 ${checkinCount} 次`);
    if (settings.autoRedeemGrowth) parts.push(`领奖 ${growthCount} 次`);
    if (settings.autoRefreshLogin) parts.push(`续期 ${refreshCount} 个`);
    if (manual) await load({ force: true }).catch(() => {});
    return { toast: parts.length > 0 ? `已完成：${parts.join(' · ')}` : '没有需要做的事', refresh: true };
  }

  /** 切换某个版本的当前号：写该区域自己的 active.json，并记住面板焦点。 */
  async function writePointer(realm, hash) {
    await writeJsonAtomic(pointerPath(realm), { version: 1, uidHash: hash });
    settings = { ...settings, focus: `${realm}:${hash}` };
    await patchSettings({ focus: settings.focus }).catch(() => {});
  }

  // —— 面板注册 ——

  function realmPanel(realm) {
    const label = REALM_LABEL[realm];
    return {
      // 一块固定布局，会变的东西全走 data 绑定：首帧、刷新、切号同一棵树，
      // 不会因为「当时没登录」而停在另一种视图上。
      view: () => ({
        type: 'stack',
        title: `${label}版`,
        children: [
          {
            type: 'row',
            children: [
              {
                type: 'metric',
                label: '剩余积分',
                value: { $: 'data.remain' },
                tone: { $: 'data.remainTone' },
                caption: { $: 'data.nickname' },
              },
              { type: 'metric', label: '已用', value: { $: 'data.used' }, caption: { $: 'data.total' } },
            ],
          },
          { type: 'callout', text: { $: 'data.errorNote' }, tone: { $: 'data.errorTone' } },
          { type: 'list', items: { $: 'data.packs' } },
          { type: 'text', text: { $: 'data.checkInLabel' }, tone: { $: 'data.checkInTone' } },
          { type: 'text', text: { $: 'data.growthLabel' }, tone: 'muted' },
          { type: 'text', text: { $: 'data.poolLabel' }, tone: 'muted' },
          { type: 'text', text: { $: 'data.accountHeading' }, tone: 'muted' },
          { type: 'list', items: { $: 'data.accountRows' } },
          { type: 'text', text: { $: 'data.updatedAt' }, tone: 'muted' },
          {
            type: 'actions',
            items: [
              { label: '刷新', action: 'refresh', icon: 'refresh' },
              { label: '签到', action: 'checkin', icon: 'check', style: 'primary' },
              { label: '领成长奖励', action: 'growth', icon: 'star' },
                    ],
          },
        ],
      }),

      data: (scope, emit) => {
        let live = true;
        const push = () => {
          if (!live || disposed) return;
          try {
            emit(buildRealmData(realm));
          } catch {
            /* 面板已关时忽略 */
          }
        };
        listeners.add(push);
        push();
        void load().catch(() => {});
        return () => {
          live = false;
          listeners.delete(push);
        };
      },

      actions: {
        refresh: () => ({
          pending: { label: '正在刷新', timeoutMs: 30_000 },
          result: async (signal) => {
            if (signal?.aborted) return { toast: '已取消' };
            await load({ force: true, signal }).catch(() => {});
            const state = stateOf(realm);
            return { toast: state.error === '' ? '已刷新' : clip(state.error, 40), refresh: true };
          },
        }),

        checkin: () => ({
          pending: { label: '正在签到', timeoutMs: 25_000 },
          result: async (signal) => {
            if (signal?.aborted) return { toast: '已取消' };
            const outcome = await doCheckIn(realm);
            if (outcome.changed) await loadRealm(realm, { force: true }).catch(() => {});
            return { toast: outcome.toast, refresh: true };
          },
        }),

        growth: () => ({
          pending: { label: '正在领取', timeoutMs: 30_000 },
          result: async (signal) => {
            if (signal?.aborted) return { toast: '已取消' };
            const outcome = await doRedeemGrowth(realm);
            if (outcome.changed) await loadRealm(realm, { force: true }).catch(() => {});
            return { toast: outcome.toast, refresh: true };
          },
        }),

    
        // 切号要联网重拉积分，必须走慢活通道；普通动作 3 秒不返回会被 App 判超时。
        switch: (scope, event) => ({
          pending: { label: '正在切换', timeoutMs: 25_000 },
          result: async () => {
            const wanted = String(event?.value?.key ?? '');
            const target = groupOf(realm).find((item) => item.key === wanted);
            if (!target) return { toast: '账号不存在' };
            if (!HASH_RE.test(target.hash)) return { toast: '账号名不合法，已取消' };
            if (target.key === stateOf(realm).key) return { toast: '已经是这个账号' };
            try {
              await writePointer(realm, target.hash);
            } catch {
              return { toast: '切换失败，请稍后再试' };
            }
            creditsCache.delete(realm);
            await loadRealm(realm, { force: true, withGrowth: false }).catch(() => {});
            return { toast: '已切换账号，可能需重启引擎', refresh: true };
          },
        }),
      },
    };
  }

  ctx.inject(['dshGo'], (child) => {
    const go = child.dshGo;
    if (!go) return;

    for (const realm of REALMS) go.panel(`wb-${realm}`, realmPanel(realm));

    go.panel('wb-settings', {
      view: () => ({
        type: 'stack',
        title: 'WorkBuddy 设置',
        children: [
          { type: 'text', text: '点一行就能开关。两个版本共用这套开关，各自的账号各算各的。', tone: 'muted' },
          { type: 'list', items: { $: 'data.rows' } },
          { type: 'callout', text: { $: 'data.note' }, tone: 'info' },
          {
            type: 'actions',
            items: [
              { label: '跑一次池内任务', action: 'run-all', icon: 'check', style: 'primary' },
              { label: '回国内版', action: 'back', icon: 'reply' },
            ],
          },
        ],
      }),

      data: (scope, emit) => {
        let live = true;
        const push = () => {
          if (!live || disposed) return;
          try {
            emit(buildSettingsData());
          } catch {
            /* 面板已关时忽略 */
          }
        };
        listeners.add(push);
        push();
        void load({ withCheckIn: false }).catch(() => {});
        return () => {
          live = false;
          listeners.delete(push);
        };
      },

      actions: {
        toggle: async (scope, event) => {
          const raw = String(event?.value?.name ?? '');
          if (raw.startsWith('pool:')) {
            const key = raw.slice('pool:'.length);
            const target = accounts.find((item) => item.key === key);
            if (!target) return { toast: '账号不存在' };
            const pool = { ...settings.pool };
            const nowOn = pool[key] === false;
            if (nowOn) delete pool[key];
            else pool[key] = false;
            settings = { ...settings, pool };
            await patchSettings({ pool }).catch(() => {});
            notify();
            return { toast: nowOn ? `${target.nickname} 已加入池` : `${target.nickname} 已移出池` };
          }
          const map = {
            'auto-checkin': ['autoCheckIn', '每天自动签到'],
            'auto-growth': ['autoRedeemGrowth', '自动兑换成长奖励'],
            'auto-refresh': ['autoRefreshLogin', '自动刷新即将过期的登录'],
          };
          const entry = map[raw];
          if (!entry) return { toast: '未知设置项' };
          const [field, label] = entry;
          const next = !settings[field];
          settings = { ...settings, [field]: next };
          try {
            await patchSettings({ [field]: next });
          } catch {
            settings = { ...settings, [field]: !next };
            return { toast: '设置保存失败' };
          }
          notify();
          return { toast: `${label}已${next ? '开' : '关'}` };
        },

        'run-all': () => ({
          pending: { label: '正在跑池内任务', timeoutMs: 90_000 },
          result: async (signal) => {
            if (signal?.aborted) return { toast: '已取消' };
            const outcome = await runDailyTasks({ manual: true });
            return { toast: outcome.toast, refresh: true };
          },
        }),

        back: () => ({ open: 'panel:wb-cn' }),
      },
    });
  });

  // —— 生命周期 ——

  void load().catch(() => {});

  const creditsTimer = setInterval(() => {
    if (disposed || inflight) return;
    void load({ force: true, withCheckIn: false }).catch(() => {});
  }, TICK_MS);
  creditsTimer.unref?.();
  timers.push(creditsTimer);

  const autoTimer = setInterval(() => {
    void runDailyTasks().catch(() => {});
  }, AUTO_TICK_MS);
  autoTimer.unref?.();
  timers.push(autoTimer);

  // 启动后 20 秒跑一次池内任务，避免和首次加载抢流量。
  const bootTimer = setTimeout(() => {
    void runDailyTasks().catch(() => {});
  }, 20_000);
  bootTimer.unref?.();
  timers.push(bootTimer);

  ctx.effect(() => () => {
    disposed = true;
    for (const timer of timers) clearInterval(timer);
    listeners.clear();
  });
}
