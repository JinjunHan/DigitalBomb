import {
  login, logout, changePassword, passkeyLogin, listPasskeys, addPasskey, removePasskey, supportsPasskeys,
} from '/auth-client.js';

const $ = id => document.getElementById(id);
const numbers = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const count = value => typeof value === 'number' && Number.isFinite(value) ? numbers.format(value) : '—';
const rate = value => typeof value === 'number' && Number.isFinite(value) ? count(value) + '%' : '—';
const compactNumber = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });
const beijing = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
const svgNs = 'http://www.w3.org/2000/svg';
const sections = { overview: '运营概览', players: '玩家查询', security: '账号安全' };
const state = { user: null, projects: [], project: '', today: '', date: '', audience: 'wechat', days: 7,
  page: '', report: null, trend: [], chartIndex: 0, category: '活跃', playerPage: 1, totalPages: 0, search: '' };
let sessionRevision = 0, pageRevision = 0, keyRevision = 0, request;

function elem(tag, className, text) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text !== undefined) item.textContent = text;
  return item;
}
function svg(tag, attrs) {
  const item = document.createElementNS(svgNs, tag);
  for (const [key, value] of Object.entries(attrs)) item.setAttribute(key, String(value));
  return item;
}
function icon(name) {
  const item = svg('svg', { class: 'icon', 'aria-hidden': 'true' });
  item.append(svg('use', { href: '#i-' + name }));
  return item;
}
function action(label, className, fn) {
  const button = elem('button', className, label);
  button.type = 'button';
  button.addEventListener('click', fn);
  return button;
}
function feedback(id, value = '', isError = false) {
  const node = $(id);
  node.textContent = value;
  node.classList.toggle('error', isError);
}
function problem(error) {
  if (error?.name === 'NotAllowedError') return '通行密钥操作已取消或超时，可以再试一次。';
  if (error?.name === 'InvalidStateError') return '这台设备已注册过该通行密钥。';
  if (error instanceof TypeError && /fetch|network|load/i.test(error.message)) return '连接失败，请检查网络后重试。';
  if (error instanceof Error && /[\u3400-\u9fff]/u.test(error.message)) return error.message;
  return '操作未完成，请稍后重试。';
}
function passkeysAvailable() {
  try { return !!supportsPasskeys(); } catch { return false; }
}
function showScreen(id) {
  for (const screen of ['boot', 'login-screen', 'app-shell']) $(screen).hidden = screen !== id;
}
function resetPrivateView() {
  request?.abort();
  ++pageRevision; ++keyRevision;
  Object.assign(state, { report: null, trend: [], project: '', projects: [], date: '', page: '', playerPage: 1, totalPages: 0, search: '' });
  for (const id of ['kpis','retention-rows','metrics-body','chart-detail','trend-chart','players-body','key-list','project-select','account-name','avatar','crumb-project','page-sub','player-count','page-number','data-cutoff','metric-note','retention-note']) $(id).replaceChildren();
  for (const id of ['global-msg', 'password-msg', 'key-msg']) feedback(id);
  $('search-id').value = ''; $('password-form').reset(); $('key-form').reset(); $('login-password').value = '';
}
function showLogin(message = '') {
  state.user = null;
  resetPrivateView();
  $('login-password').type = 'password';
  $('toggle-password').textContent = '显示';
  $('toggle-password').setAttribute('aria-pressed', 'false');
  feedback('login-msg', message);
  $('key-login-area').hidden = !passkeysAvailable();
  showScreen('login-screen');
  document.title = '管理员登录 · 运营控制台';
}
function expiredSession() {
  ++sessionRevision;
  showLogin('登录已过期，请重新登录。');
}
function accountError(error, target) {
  if (error?.status === 401) expiredSession();
  else feedback(target, problem(error), true);
}
function connectDestination() {
  const values = new URLSearchParams(location.search).getAll('next');
  if (values.length !== 1) return null;
  const match = values[0].match(/^\/connect\/[A-Za-z0-9_-]{8,160}$/);
  return match && match[0] === values[0] ? values[0] : null;
}
function requiresProjectSignIn() {
  return !!connectDestination() && new URLSearchParams(location.search).get('reauth') === '1';
}
async function session(message = '') {
  const revision = ++sessionRevision;
  try {
    const response = await fetch('/api/session', { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok && response.status !== 401) throw Error('无法获取登录状态，请重新连接。');
    const data = response.ok ? await response.json() : { user: null };
    if (revision !== sessionRevision) return;
    const reauth = requiresProjectSignIn();
    if (!data.user || reauth) {
      showLogin(message || (reauth ? '项目要求重新验证管理员身份。' : ''));
      return;
    }
    if (data.user.id !== state.user?.id) resetPrivateView();
    state.user = data.user;
    const next = connectDestination();
    if (next && !state.user.mustChangePassword) { showScreen('boot'); location.assign(next); return; }
    state.today = data.today;
    state.date = state.date || data.today;
    state.projects = data.projects || [];
    if (!state.projects.some(p => p.id === state.project)) state.project = state.projects[0]?.id || '';
    $('project-select').replaceChildren(...state.projects.map(p => {
      const option = elem('option', '', p.name); option.value = p.id; return option;
    }));
    $('project-select').value = state.project;
    $('account-name').textContent = state.user.username;
    $('avatar').textContent = Array.from(state.user.username || '管')[0].toLocaleUpperCase();
    $('report-date').max = state.today;
    $('report-date').value = state.date;
    $('audience').value = state.audience;
    showScreen('app-shell');
    await renderPage();
  } catch (err) {
    if (revision !== sessionRevision) return;
    resetPrivateView(); state.user = null;
    $('boot-text').textContent = problem(err); $('boot-retry').hidden = false; showScreen('boot');
  }
}
function pageFromHash() {
  if (state.user.mustChangePassword) return 'security';
  const name = location.hash.slice(1);
  return Object.hasOwn(sections, name) ? name : 'overview';
}
async function statistics(part, args) {
  const path = '/api/projects/' + encodeURIComponent(state.project) + '/' + part;
  const query = new URLSearchParams({ date: state.date, audience: state.audience, ...args });
  const signal = request.signal;
  const response = await fetch(path + '?' + query, { credentials: 'same-origin', cache: 'no-store', signal });
  if (response.status === 401) {
    if (!signal.aborted) expiredSession();
    throw Error('请重新登录。');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Error(typeof data.error === 'string' ? data.error : typeof data.message === 'string' ? data.message : '查询失败，请稍后重试。');
  return data;
}
async function renderPage() {
  if (!state.user) return;
  const revision = ++pageRevision;
  ++keyRevision;
  request?.abort(); request = new AbortController();
  state.page = pageFromHash();
  const name = sections[state.page], forced = !!state.user.mustChangePassword;
  const working = state.page !== 'security';
  $('page-title').textContent = name;
  document.title = name + ' · 运营控制台';
  $('crumb-project').textContent = working ? state.projects.find(p => p.id === state.project)?.name || '项目工作区' : '管理员账号';
  $('crumb-page').textContent = name;
  $('page-sub').textContent = state.page === 'overview' ? '按北京时间查看活跃、对局与留存。' :
    state.page === 'players' ? '查看当天活跃玩家，也可按玩家 ID 查询历史账号。' : '管理 ' + state.user.username + ' 的登录方式。';
  for (const link of document.querySelectorAll('#main-nav a')) {
    link.hidden = forced && link.dataset.page !== 'security';
    if (link.dataset.page === state.page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  $('project-box').hidden = forced || !state.projects.length;
  $('filters').hidden = !working || !state.project;
  $('no-projects').hidden = !working || !!state.project;
  for (const p of Object.keys(sections)) $(p + '-page').hidden = p !== state.page || (working && !state.project);
  feedback('global-msg');
  if (!working) {
    $('must-change').hidden = !forced;
    $('keys-panel').hidden = forced;
    if (!forced) await loadPasskeys();
    return;
  }
  if (!state.project) return;
  const page = $(state.page + '-page');
  page.setAttribute('aria-busy', 'true');
  try {
    if (state.page === 'overview') {
      state.report = null; state.trend = []; renderOverview(true);
      const result = await statistics('overview', { days: String(state.days) });
      if (revision !== pageRevision) return;
      state.report = result.report;
      state.trend = result.trend || [];
      state.chartIndex = Math.max(0, state.trend.length - 1);
      renderOverview(false);
    } else {
      playerPlaceholder('正在读取玩家记录…');
      const result = await statistics('players', { search: state.search, page: String(state.playerPage) });
      if (revision === pageRevision) renderPlayers(result);
    }
  } catch (err) {
    if (revision !== pageRevision || err?.name === 'AbortError') return;
    feedback('global-msg', problem(err), true);
    if (state.page === 'players') playerPlaceholder('玩家记录暂不可用。');
    else { state.report = null; state.trend = []; renderOverview(false); }
  } finally { if (revision === pageRevision) page.removeAttribute('aria-busy'); }
}

const cards = [
  ['active','活跃玩家','累计活跃','users','active'], ['queueAttempts','公开匹配次数','累计匹配','match','match'],
  ['games','实际开局数','累计开局','game','game'], ['friendGames','好友对战局','累计好友局','friend','friend'],
];
const groups = {
  '活跃': [
    ['registered','注册人数'],['active','活跃人数'],['opens','打开次数'],['onlineMinutes','前台在线时长（分钟）'],
    ['players','开局玩家数'],['plays','真人参局人次'],
    ['firstDayPlayers','新用户首日开局人数','single'],['firstDayPlayPercent','新用户首日开局率','percent'],
    ['secondGamePercent','首局新用户当日再玩率','percent'],['minutesPerActive','活跃用户人均前台分钟','single'],
  ],
  '匹配': [
    ['queueAttempts','发起匹配次数'],['queueUsers','发起匹配人数'],['pairedHuman','配到真人次数'],['pairedBot','机器人兜底次数'],
    ['cancelled','主动取消次数'],['expired','掉线过期次数'],['unresolved','截至期末未完成次数'],
    ['meanWaitSeconds','成功配对平均等待（秒）'],['humanPairPercent','真人配对率','percent'],['cancelPercent','匹配取消率','percent'],
  ],
  '对局': [
    ['games','实际开局数'],['publicHuman','公开真人局'],['publicBot','公开人机局'],['friendGames','好友对战局'],
    ['unknownMode','历史模式未知局'],['players','开局玩家数'],['plays','真人参局人次'],['gamesPerPlayer','对战玩家人均局数','single'],
  ],
  '好友与分享': [
    ['friendRooms','好友建房次数'],['inviteJoins','邀请卡成功进房次数'],['friendGames','好友对战局'],
    ['startedFriendRooms','当日所建房间中已开局数','single'],['friendRoomStartPercent','当日好友房成局率','percent'],
    ['shares','发起微信分享次数'],['sharers','发起分享人数'],['shareInvite','好友房邀请分享'],
    ['shareMenu','普通菜单分享'],['shareBattle','战绩分享'],['shareDaily','每日一题分享'],
  ],
  '每日一题': [['dailyAttempts','参与人次'],['dailySolved','通关人次']],
};
const groupNotes = {
  '活跃': '活跃人数按账号去重。前台时长按已确认的在线区间累加。',
  '匹配': '每个被服务器接受的公开排队请求计一次。',
  '对局': '双方锁定底牌计一局。早期双人对局缺少模式记录，归入历史模式未知局。',
  '好友与分享': '分享按发起次数统计。成功进房取服务端确认的邀请卡加入记录。',
  '每日一题': '同一玩家同一天首次有效提交计一次参与，解出计一次通关。',
};
function renderMetrics() {
  for (const button of $('metric-tabs').children) button.setAttribute('aria-pressed', String(button.textContent === state.category));
  const r = state.report;
  $('metrics-body').replaceChildren(...groups[state.category].map(([key,label,kind]) => {
    const row = elem('tr');
    const daily = kind ? r?.[key] : r?.daily?.[key];
    row.append(elem('td', '', label), elem('td', '', kind === 'percent' ? rate(daily) : count(daily)),
      elem('td', '', kind ? '—' : count(r?.cumulative?.[key])));
    return row;
  }));
  $('metric-note').textContent = groupNotes[state.category];
}
function renderOverview(loading) {
  const r = state.report;
  $('kpis').replaceChildren(...cards.map(([key,title,summary,symbol,color]) => {
    const card = elem('article', 'kpi'), name = elem('div','kpi-title',title), stamp = elem('span','kpi-icon ' + color);
    stamp.append(icon(symbol)); name.append(stamp);
    const foot = elem('div','kpi-foot',summary); foot.append(elem('b','',count(r?.cumulative?.[key])));
    card.append(name,elem('div','kpi-value',count(r?.daily?.[key])),foot);
    return card;
  }));
  const since = r?.trackingStartedAt ? beijing.format(new Date(r.trackingStartedAt)) : '';
  $('data-cutoff').textContent = loading ? '正在读取…' : since ? '采集起点 ' + since : '';
  if (r) $('page-sub').textContent = r.partialDay ? (r.date === state.today ? '今天的数据持续更新，按北京时间统计。' : '选定日期仅覆盖部分自然日，按北京时间统计。') : '按北京时间查看活跃、对局与留存。';
  const labels = { 1: '次日', 7: '7 日', 30: '30 日' };
  $('retention-rows').replaceChildren(...[1,7,30].map(days => {
    const datum = r?.retention?.find(item => item.days === days);
    const row = elem('div','retention-row'), label = elem('strong','',labels[days]);
    label.append(elem('small','','D' + days));
    if (datum?.cohort) label.title = '注册日 ' + datum.cohort;
    row.append(label,elem('span','',count(datum?.returned) + ' / ' + count(datum?.registered)),
      elem('span','retention-rate' + (datum?.percent == null ? ' none' : ''),rate(datum?.percent)));
    return row;
  }));
  $('retention-note').textContent = '按注册日追踪回访。无样本或早于采集起点时显示横线。';
  for (const b of $('trend-period').children) b.setAttribute('aria-pressed', String(Number(b.dataset.days) === state.days));
  renderMetrics(); drawChart(loading);
}

const series = { active: '活跃玩家', games: '实际开局', friendGames: '好友局', opens: '打开次数' };
const visibleSeries = new Set(['active','games']);
const chartPad = { left: 32, right: 12, top: 13, bottom: 25 };
function drawChart(loading = false) {
  if (state.page !== 'overview' || $('overview-page').hidden) return;
  const chart = $('trend-chart'), detail = $('chart-detail');
  const width = Math.round(chart.getBoundingClientRect().width), height = chart.clientHeight;
  if (width < 80 || height < 50) return;
  chart.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
  chart.replaceChildren(); detail.replaceChildren();
  const rows = state.trend, orderedSeries = Object.keys(series).filter(key => visibleSeries.has(key));
  const {left,right,top,bottom} = chartPad;
  const span = width-left-right, baseline = height-bottom, plotHeight = baseline-top;
  const x = i => rows.length < 2 ? left+span/2 : left+span*i/(rows.length-1);
  const values = rows.flatMap(row => orderedSeries.map(key => row[key]).filter(Number.isFinite));
  function label(text, attrs) { const t = svg('text',attrs); t.textContent = text; chart.append(t); }
  if (!values.length) {
    label(loading ? '正在读取趋势…' : '此时段暂无采集记录', {x:width/2, y:height/2, 'text-anchor':'middle', class:'chart-empty'});
    detail.textContent = rows.length ? rows[0].date + ' 至 ' + rows[rows.length-1].date : '—';
    return;
  }
  const rawStep = Math.max(1,Math.max(...values)/4);
  const base = Math.pow(10,Math.floor(Math.log10(rawStep)));
  const step = [1,2,5,10].find(n => n >= rawStep/base)*base;
  const max = step*4;
  const y = value => baseline - value/max*plotHeight;
  for (let i = 0; i <= 4; i++) {
    const value = step*i, at = y(value);
    chart.append(svg('line',{x1:left,x2:width-right,y1:at,y2:at,class:'chart-grid'}));
    label(compactNumber.format(value),{x:left-6,y:at+4,'text-anchor':'end',class:'chart-axis'});
  }
  const tickCount = Math.min(rows.length, width < 410 ? 4 : 6);
  for (let i = 0; i < tickCount; i++) {
    const idx = tickCount === 1 ? 0 : Math.round((rows.length-1)*i/(tickCount-1));
    label(rows[idx].date.slice(5),{x:x(idx),y:height-5,'text-anchor':idx===0?'start':idx===rows.length-1?'end':'middle',class:'chart-axis'});
  }
  const index = Math.min(Math.max(0,state.chartIndex),rows.length-1);
  chart.append(svg('line',{x1:x(index),x2:x(index),y1:top,y2:baseline,class:'chart-guide'}));
  for (const key of orderedSeries) {
    let path = '', fresh = true;
    for (let i = 0; i < rows.length; i++) {
      const v = rows[i][key];
      if (!Number.isFinite(v)) { fresh = true; continue; }
      path += (fresh?'M':'L') + x(i) + ' ' + y(v) + ' '; fresh = false;
    }
    if (path) chart.append(svg('path',{d:path,class:'chart-line color-'+key}));
    for (let i = 0; i < rows.length; i++) {
      const v = rows[i][key];
      if (Number.isFinite(v) && (i===index || rows.length<=7 || (!Number.isFinite(rows[i-1]?.[key]) && !Number.isFinite(rows[i+1]?.[key])))) {
        chart.append(svg('circle',{cx:x(i),cy:y(v),r:i===index?4:2.7,class:'chart-point color-'+key}));
      }
    }
  }
  detail.append(elem('strong','',rows[index].date));
  for (const key of orderedSeries) detail.append(elem('span','',series[key]+' '+count(rows[index][key])));
}
function chartPointer(event) {
  if (!state.trend.length) return;
  const box = $('trend-chart').getBoundingClientRect();
  const ratio = (event.clientX-box.left-chartPad.left)/(box.width-chartPad.left-chartPad.right);
  const index = Math.min(state.trend.length-1, Math.max(0,Math.round(ratio*(state.trend.length-1))));
  if (index !== state.chartIndex) { state.chartIndex = index; drawChart(); }
}

function playerPlaceholder(text) {
  const row = elem('tr'), cell = elem('td','empty-row',text); cell.colSpan = 7;
  row.append(cell); $('players-body').replaceChildren(row);
  $('prev-page').disabled = true; $('next-page').disabled = true;
  $('page-number').textContent = ''; $('player-count').textContent = '';
}
function renderPlayers(result) {
  const rows = result.rows || [];
  state.playerPage = result.page; state.totalPages = Math.ceil(result.total/result.pageSize);
  if (rows.length) {
    $('players-body').replaceChildren(...rows.map(p => {
      const row = elem('tr'), user = elem('td'), id = elem('span','player-id',p.userId);
      user.append(id);
      if (navigator.clipboard?.writeText) {
        const copy = action('', 'copy-id', async () => {
          try { await navigator.clipboard.writeText(p.userId); feedback('global-msg','玩家 ID 已复制。'); }
          catch { feedback('global-msg','复制未完成，请选中玩家 ID 手动复制。',true); }
        });
        copy.append(icon('copy')); copy.setAttribute('aria-label','复制玩家 ID '+p.userId); copy.title='复制玩家 ID'; user.append(copy);
      }
      row.append(user, ...['matchesToday','matchesTotal','gamesToday','gamesTotal','friendGamesToday','friendGamesTotal'].map(k => elem('td','',count(p[k]))));
      return row;
    }));
  } else playerPlaceholder(state.search ? '没有找到符合条件的玩家。' : '当天暂无活跃玩家。');
  $('player-count').textContent = '共 '+count(result.total)+' 位玩家';
  $('page-number').textContent = state.totalPages ? state.playerPage+' / '+state.totalPages : '—';
  $('prev-page').disabled = state.playerPage <= 1;
  $('next-page').disabled = state.playerPage >= state.totalPages;
}

async function loadPasskeys() {
  if (!state.user || state.user.mustChangePassword || state.page !== 'security') return;
  const owner = state.user?.id, revision = ++keyRevision;
  const list = $('key-list');
  list.replaceChildren(elem('li','empty-key','正在读取…'));
  const supported = passkeysAvailable();
  $('key-form').hidden = !supported;
  if (!supported) feedback('key-msg','此浏览器不支持绑定通行密钥。');
  try {
    const items = await listPasskeys();
    if (revision !== keyRevision || state.user?.id !== owner || state.page !== 'security') return;
    if (!items.length) { list.replaceChildren(elem('li','empty-key','尚未绑定通行密钥。')); return; }
    list.replaceChildren(...items.map(key => {
      const li = elem('li'), detail = elem('div','key-info'), name = key.name || '通行密钥';
      detail.append(elem('strong','',name));
      const at = new Date(key.createdAt);
      if (Number.isFinite(at.getTime())) detail.append(elem('small','','绑定于 '+beijing.format(at)));
      const remove = action('移除','remove-key',async () => {
        if (!window.confirm('确定移除“'+name+'”？本设备此后无法使用这把密钥登录。')) return;
        remove.disabled = true;
        try { await removePasskey(key.id); feedback('key-msg','通行密钥已移除。'); await loadPasskeys(); }
        catch (err) { accountError(err, 'key-msg'); }
        finally { remove.disabled = false; }
      });
      remove.setAttribute('aria-label','移除 '+name); li.append(detail, remove); return li;
    }));
  } catch (err) {
    if (revision === keyRevision) {
      list.replaceChildren(elem('li','empty-key','通行密钥列表暂不可用。'));
      accountError(err, 'key-msg');
    }
  }
}
async function signIn(byKey) {
  const submit = $('login-submit'), key = $('login-passkey');
  if (submit.disabled || key.disabled) return;
  submit.disabled = true; key.disabled = true; feedback('login-msg');
  const button = byKey ? key : submit, original = button.textContent;
  if (!byKey) button.textContent = '正在登录…';
  try {
    if (byKey) await passkeyLogin();
    else await login($('login-name').value.trim(), $('login-password').value);
    $('login-password').value = '';
    if (requiresProjectSignIn()) {
      const url = new URL(location.href);
      url.searchParams.delete('reauth');
      history.replaceState(null, '', url.pathname + url.search + url.hash);
    }
    await session();
  } catch (err) { feedback('login-msg',problem(err),true); }
  finally { if (!byKey) button.textContent = original; submit.disabled = false; key.disabled = false; }
}

$('boot-retry').addEventListener('click', () => { $('boot-retry').hidden = true; $('boot-text').textContent='正在连接…'; void session(); });
$('login-form').addEventListener('submit', e => { e.preventDefault(); void signIn(false); });
$('login-passkey').addEventListener('click', () => void signIn(true));
$('toggle-password').addEventListener('click', () => {
  const field = $('login-password'), visible = field.type === 'password';
  field.type = visible ? 'text' : 'password';
  $('toggle-password').textContent = visible ? '隐藏' : '显示'; $('toggle-password').setAttribute('aria-pressed',String(visible));
});
$('logout').addEventListener('click', async () => {
  const button = $('logout'); button.disabled = true;
  try {
    await logout();
    ++sessionRevision;
    history.replaceState(null, '', location.pathname);
    $('login-form').reset();
    showLogin('已退出登录。');
  } catch (err) { feedback('global-msg',problem(err),true); }
  finally { button.disabled = false; }
});
$('password-form').addEventListener('submit', async e => {
  e.preventDefault(); const button = e.currentTarget.querySelector('button[type=submit]');
  const current = $('current-password').value, next = $('new-password').value;
  if (next !== $('confirm-password').value) { feedback('password-msg','两次输入的新密码不一致。',true); return; }
  if (next.length < 12 || next.length > 128) { feedback('password-msg','新密码需为 12 至 128 个字符。',true); return; }
  if (button.disabled) return;
  button.disabled = true; feedback('password-msg');
  try {
    await changePassword(current,next); $('password-form').reset(); await session('密码已更新，请重新登录。');
    if (state.user) feedback(state.page==='security'?'password-msg':'global-msg','管理员密码已更新。');
  } catch (err) { accountError(err, 'password-msg'); }
  finally { button.disabled = false; }
});
$('key-form').addEventListener('submit', async e => {
  e.preventDefault(); const button=e.currentTarget.querySelector('button[type=submit]'), name=$('key-name').value.trim();
  if (!name || name.length > 48) { feedback('key-msg','请输入 1 至 48 个字符的设备名称。',true); return; }
  if (button.disabled) return;
  button.disabled = true; feedback('key-msg');
  try { await addPasskey(name); $('key-form').reset(); feedback('key-msg','通行密钥已绑定，下次可以用它登录。'); await loadPasskeys(); }
  catch (err) { accountError(err, 'key-msg'); }
  finally { button.disabled = false; }
});

for (const name of Object.keys(groups)) {
  const button=action(name,'',()=>{state.category=name;renderMetrics();});
  $('metric-tabs').append(button);
}
for (const [key,name] of Object.entries(series)) {
  const button = action('', '', () => {
    if (visibleSeries.has(key)) {
      if (visibleSeries.size === 1) return;
      visibleSeries.delete(key);
    } else visibleSeries.add(key);
    button.setAttribute('aria-pressed',String(visibleSeries.has(key))); drawChart();
  });
  button.append(elem('span','legend-dot color-'+key),document.createTextNode(name));
  button.setAttribute('aria-pressed',String(visibleSeries.has(key))); $('chart-legend').append(button);
}
for (const b of $('trend-period').children) b.addEventListener('click',()=>{
  const days=Number(b.dataset.days); if (days !== state.days) { state.days=days; void renderPage(); }
});
$('trend-chart').addEventListener('pointerdown',chartPointer);
$('trend-chart').addEventListener('pointermove',e=>{ if(e.pointerType==='mouse') chartPointer(e); });
$('trend-chart').addEventListener('keydown',e=>{
  if (!state.trend.length || !['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) return;
  e.preventDefault();
  state.chartIndex = e.key==='Home' ? 0 : e.key==='End' ? state.trend.length-1 : Math.max(0,Math.min(state.trend.length-1,state.chartIndex+(e.key==='ArrowRight'?1:-1)));
  drawChart();
});
if (typeof ResizeObserver==='function') new ResizeObserver(()=>drawChart()).observe($('chart-holder'));
else window.addEventListener('resize',()=>drawChart());
$('project-select').addEventListener('change',()=>{
  state.project=$('project-select').value;state.playerPage=1;state.search='';$('search-id').value='';
  void renderPage();
});
$('audience').addEventListener('change',()=>{ state.audience=$('audience').value;state.playerPage=1;void renderPage(); });
$('report-date').addEventListener('change',()=>{
  const input=$('report-date');
  if (!input.value || !input.checkValidity()) {input.value=state.date;feedback('global-msg','请选择不晚于今天的有效日期。',true);return;}
  state.date=input.value;state.playerPage=1;void renderPage();
});
$('player-search').addEventListener('submit',e=>{e.preventDefault(); state.search=$('search-id').value.trim();state.playerPage=1;void renderPage();});
$('search-id').addEventListener('search',()=>{if (!$('search-id').value && state.search) {state.search='';state.playerPage=1;void renderPage();}});
$('prev-page').addEventListener('click',()=>{if(state.playerPage>1){state.playerPage--;void renderPage();}});
$('next-page').addEventListener('click',()=>{if(state.playerPage<state.totalPages){state.playerPage++;void renderPage();}});
window.addEventListener('hashchange',()=>{void renderPage(); window.scrollTo(0,0);});
window.addEventListener('pageshow',e=>{if(e.persisted){showScreen('boot');void session();}});
void session();
