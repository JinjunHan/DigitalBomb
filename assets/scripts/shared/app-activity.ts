import type { ShareSource } from './protocol';

function activityId() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + '-' + Math.random().toString(36).slice(2);
}

/** Owned by the game scene so a transport reconnect or login retry keeps the same visit. */
export class AppActivity {
  visitId: string | null = activityId();
  private pending: { userId: string; id: string; source: ShareSource }[] = [];

  setVisible(visible: boolean) {
    if (visible === (this.visitId !== null)) return false;
    this.visitId = visible ? activityId() : null;
    return true;
  }
  share(userId: string, source: ShareSource) {
    if (this.pending.length >= 32) this.pending.shift();
    this.pending.push({ userId, id: activityId(), source });
  }
  sharesFor(userId: string) {
    const shares = this.pending.filter(item => item.userId === userId).map(({ id, source }) => ({ id, source }));
    return shares.length ? shares : undefined;
  }
  acknowledge(userId: string, ids: string[]) {
    this.pending = this.pending.filter(item => item.userId !== userId || !ids.includes(item.id));
  }
}
