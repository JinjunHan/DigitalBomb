import type { Snapshot, ServerMessage, Command, ShareSource } from './shared/protocol';
import { AppActivity } from './shared/app-activity';
import type { LeaderboardSnapshot, ServerDailySnapshot } from './shared/leaderboard';
import { getWechatLoginCode } from './shared/wechat-login';
import { cachedSharingConfig, validSharingConfig, type SharingConfig } from './shared/wechat-flow';
import { apiBase, requestJson, read, write, wechat } from './Platform';
export class Connection {
  constructor(private activity = new AppActivity()) {}
  state: Snapshot | null = null; online = false; offset = 0;
  onState: () => void = () => {}; onStatus: () => void = () => {}; onError: (s: string) => void = () => {};
  private ws: any; private token = ''; private stopped = false; private retry?: ReturnType<typeof setTimeout>; private heartbeat?: ReturnType<typeof setInterval>;
  private retryAttempt = 0;
  private pending = new Map<string, { cmd: Command; resolve: () => void; reject: (e: Error) => void; timeout: ReturnType<typeof setTimeout> }>();
  private sequence = 0;
  now() { return Date.now() + this.offset; }
  private sharing: SharingConfig = {enabled: false, images: []};
  private sharingRequest?: Promise<void>;
  refreshSharing(): Promise<void> {
    if (this.sharingRequest) return this.sharingRequest;
    const base = apiBase();
    const key = 'sharing-v1-' + base;
    const cached = cachedSharingConfig(read(key), Date.now());
    if (cached) { this.applySharing(cached); return Promise.resolve(); }
    this.sharingRequest = requestJson(base + '/api/wechat-sharing', 'GET').then(config => {
      if (!validSharingConfig(config)) throw Error('Invalid sharing configuration');
      write(key, JSON.stringify({savedAt: Date.now(), config}));
      this.applySharing(config);
    }).catch(() => this.applySharing({enabled: false, images: []})).finally(() => { this.sharingRequest = undefined; });
    return this.sharingRequest;
  }
  private applySharing(config: SharingConfig) {
    this.sharing = config;
    if (this.stopped || !this.state) return;
    this.state.wechatSharingEnabled = config.enabled;
    this.state.wechatShareImages = config.images;
    this.onState();
  }
  async start() {
    this.stopped = false;
    const base = apiBase(); if (!base) throw Error('微信真机需要配置后端地址和正式登录，当前可在浏览器体验本地版本');
    const wx = wechat();
    const code = wx ? await getWechatLoginCode(wx) : undefined;
    if (this.stopped) return;
    const [auth] = await Promise.all([requestJson(base + '/api/login', 'POST', { token: read('token'), code }), this.refreshSharing()]);
    if (this.stopped) return;
    this.token = auth.token; write('token', auth.token); this.open();
  }
  reconnectNow() {
    if (this.stopped || this.online) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.retryAttempt = 0;
    if (this.token) {
      const prev = this.ws;
      this.ws = undefined;
      try { prev?.close(); } catch { /* ignore */ }
      this.open();
    }
  }
  private open() {
    if (this.stopped) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    const url = apiBase().replace(/^http/, 'ws') + '/ws';
    let socket: any;
    const opened = () => {
      if (this.ws === socket) this.send({ action: 'auth', token: this.token, sharingViaHttp: true, visitId: this.activity.visitId });
    };
    const message = (event: any) => {
      if (this.ws !== socket) return;
      let m: ServerMessage; try { m = JSON.parse(event.data); } catch { return; }
      if (m.type === 'state' && m.state) {
        const wasOffline = !this.online; this.online = true; this.retryAttempt = 0; this.offset = m.state.serverNow - Date.now(); this.state = { ...m.state, wechatSharingEnabled: this.sharing.enabled, wechatShareImages: this.sharing.images };
        if (Array.isArray(m.receivedShares)) this.activity.acknowledge(m.state.me.id, m.receivedShares);
        if (wasOffline) { this.sendHeartbeat(); for (const p of this.pending.values()) this.send(p.cmd); this.onStatus(); }
        this.onState(); return;
      }
      const p = m.id ? this.pending.get(m.id) : undefined;
      if (p) { clearTimeout(p.timeout); this.pending.delete(m.id!); m.type === 'error' ? p.reject(Error(m.message)) : p.resolve(); }
      else if (m.type === 'error') this.onError(m.message ?? '操作失败');
    };
    const closed = (event: any) => {
      if (this.ws !== socket) return;
      this.online = false; if (this.heartbeat) clearInterval(this.heartbeat); this.onStatus();
      if (event.code === 4001) { this.stopped = true; this.onError('账号已在另一窗口登录，请使用无痕窗口体验另一位玩家'); return; }
      if (!this.stopped) {
        const delay = Math.min(4000, [1000, 1800, 2800, 4000][this.retryAttempt++] ?? 4000);
        this.retry = setTimeout(() => this.open(), delay);
      }
    };
    if (wechat()) {
      socket = wechat().connectSocket({ url }); this.ws = socket; socket.onOpen(opened); socket.onMessage(message); socket.onClose(closed); socket.onError(() => {});
    } else { socket = new WebSocket(url); this.ws = socket; socket.onopen = opened; socket.onmessage = message; socket.onclose = closed; socket.onerror = () => {}; }
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = setInterval(() => this.sendHeartbeat(), 5000);
  }
  private sendHeartbeat() {
    if (!this.online || !this.state) return;
    const shares = this.state.activityTracking ? this.activity.sharesFor(this.state.me.id) : undefined;
    this.send({ action: 'heartbeat', visitId: this.activity.visitId, shares });
  }
  setVisible(visible: boolean) {
    if (this.activity.setVisible(visible)) this.sendHeartbeat();
  }
  recordShare(source: ShareSource) {
    if (!this.state?.activityTracking) return;
    this.activity.share(this.state.me.id, source);
    this.sendHeartbeat();
  }
  private send(data: unknown) { try { const value = JSON.stringify(data); if (wechat()) this.ws.send({ data: value }); else this.ws.send(value); } catch { /* Retry after authenticated reconnect. */ } }
  command(action: string, payload: Record<string, unknown> = {}): Promise<void> {
    if (!this.online) return Promise.reject(Error('正在恢复连接，请稍等'));
    const id = Date.now().toString(36) + '-' + (++this.sequence) + '-' + Math.random().toString(36).slice(2, 8);
    const cmd = { id, action, payload };
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { this.pending.delete(id); reject(Error('确认超时，请查看同步后的状态')); }, 12000);
      this.pending.set(id, { cmd, resolve, reject, timeout }); this.send(cmd);
    });
  }
  async fetchDaily(): Promise<ServerDailySnapshot> {
    const base = apiBase();
    const token = this.token || read('token');
    if (!base || !token) throw Error('尚未登录');
    return requestJson(`${base}/api/daily?token=${encodeURIComponent(token)}`, 'GET');
  }
  async submitDaily(digits: string): Promise<{ snapshot: ServerDailySnapshot; hits: number }> {
    const base = apiBase();
    const token = this.token || read('token');
    if (!base || !token) throw Error('尚未登录');
    return requestJson(`${base}/api/daily/guess`, 'POST', { token, digits });
  }
  async fetchLeaderboard(): Promise<LeaderboardSnapshot> {
    const base = apiBase();
    const token = this.token || read('token');
    if (!base) throw Error('服务地址未配置');
    const qs = token ? `?token=${encodeURIComponent(token)}` : '';
    return requestJson(`${base}/api/leaderboard${qs}`, 'GET');
  }
  stop() { this.stopped = true; clearTimeout(this.retry); clearInterval(this.heartbeat); this.ws?.close(); for (const p of this.pending.values()) { clearTimeout(p.timeout); p.reject(Error('连接已关闭')); } this.pending.clear(); }
}
