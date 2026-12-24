// Shared with the Node 24 evaluation driver. Keep imports and types erasable.
interface Waiter { owner: string; id: string; grant(): void; parallelChild: boolean }
interface Group { active: Waiter[]; queue: Waiter[]; nextAt: number; timer?: ReturnType<typeof setTimeout> }

export function parallelChildren(mode: string | undefined, provider: string, serial = false) {
  return !serial && (mode === 'auto' || mode === 'ultra') && ['openai', 'anthropic', 'responses'].includes(provider);
}

/** FIFO across runs. Only two explicitly marked read-only children of one run may overlap. */
export class RequestScheduler {
  private groups = new Map<string, Group>();
  private readonly gapMs: number;
  constructor(gapMs = 1000) { this.gapMs = gapMs; }
  hasActive(groupId: string, owner: string) {
    return this.groups.get(groupId)?.active.some(w => w.owner === owner) ?? false;
  }
  acquire(groupId: string, owner: string, id: string, grant: () => void, parallelChild = false) {
    const group: Group = this.groups.get(groupId) ?? { active: [], queue: [], nextAt: 0 };
    this.groups.set(groupId, group);
    const same = (w: Waiter) => w.owner === owner && w.id === id;
    if (group.active.some(same) || group.queue.some(same)) return;
    group.queue.push({ owner, id, grant, parallelChild }); this.pump(group);
  }
  release(groupId: string, owner: string, id: string, cooldownUntil = 0) {
    const group = this.groups.get(groupId); if (!group) return;
    const index = group.active.findIndex(w => w.owner === owner && w.id === id);
    if (index < 0) return;
    group.active.splice(index, 1);
    if (Number.isFinite(cooldownUntil)) group.nextAt = Math.max(group.nextAt, cooldownUntil);
    this.pump(group);
  }
  cancel(owner: string, id?: string) {
    for (const group of this.groups.values()) {
      const keep = (w: Waiter) => w.owner !== owner || (id !== undefined && w.id !== id);
      group.queue = group.queue.filter(keep);
      group.active = group.active.filter(keep);
      this.pump(group);
    }
  }
  private pump(group: Group) {
    if (group.timer) { clearTimeout(group.timer); group.timer = undefined; }
    const head = group.queue[0];
    if (!head || group.active.length >= 2) return;
    const first = group.active[0];
    if (first && !(first.parallelChild && head.parallelChild && head.owner === first.owner)) return;
    const delay = group.nextAt - Date.now();
    if (delay > 0) { group.timer = setTimeout(() => this.pump(group), Math.min(delay, 2147483647)); return; }
    group.queue.shift();
    group.active.push(head);
    group.nextAt = Date.now() + this.gapMs;
    head.grant();
    // Re-check the second slot even when both requests were already queued behind a parent.
    if (group.queue.length) this.pump(group);
  }
}
