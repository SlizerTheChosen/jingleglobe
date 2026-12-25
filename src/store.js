import { uid, mem } from './util.js';
// Uses the shared database when it is there; otherwise keeps the globe on this device so the site still works.
const api = async (m, p, b) => { const r = await fetch('/api/' + p, { method: m, headers: { 'content-type': 'application/json', 'x-key': key }, body: b && JSON.stringify(b) }); if (!r.ok) throw Object.assign(new Error((await r.json().catch(() => ({}))).error || 'That did not save. Try again.'), { status: r.status }); return r.json(); };
export const key = mem.get('key') || (() => { const k = uid(28); mem.set('key', k); return k; })();
let own = ''; crypto.subtle?.digest('SHA-256', new TextEncoder().encode(key)).then(b => own = [...new Uint8Array(b)].slice(0, 8).map(x => x.toString(16).padStart(2, '0')).join(''));
export const store = { shared: null, id: null, items: [], meta: {}, get own() { return own; }, isMine: i => i.own === own || i.own === 'local',
  async init() { try { const r = await api('GET', 'ping'); this.shared = r.ok === true; } catch { this.shared = false; } },
  async create(meta) { if (this.shared) this.id = (await api('POST', 'globes', { meta })).id; else this.id = 'local-' + uid(6); this.meta = meta; this.items = []; this.save(); return this.id; },
  async open(id) { this.id = id; if (id.startsWith('local-')) { const d = mem.get('g:' + id); if (!d) return false; this.meta = d.meta; this.items = d.items; return true; } if (!this.shared) return false; try { const d = await api('GET', 'globes/' + id); this.meta = d.meta; this.items = d.items; return true; } catch (e) { if (e.status === 404) return false; throw e; } },
  get local() { return !this.shared || this.id?.startsWith('local-'); }, save() { if (this.local && this.id) mem.set('g:' + this.id, { meta: this.meta, items: this.items }); },
  async add(type, d) { const it = { id: uid(), type, d, own: own || 'local', at: Date.now() }; if (!this.local) Object.assign(it, await api('POST', `globes/${this.id}/items`, { id: it.id, type, d })); this.items.push(it); this.save(); return it; },
  async edit(it, d) { it.d = { ...it.d, ...d }; if (!this.local) await api('PUT', `globes/${this.id}/items/${it.id}`, { d: it.d }); this.save(); },
  async del(it) { if (!this.local) await api('DELETE', `globes/${this.id}/items/${it.id}`); this.items = this.items.filter(x => x !== it); this.save(); },
  async setMeta(m) { this.meta = { ...this.meta, ...m }; if (!this.local) await api('PUT', 'globes/' + this.id, { meta: this.meta }); this.save(); },
  async report(it) { if (!this.local) await api('POST', `globes/${this.id}/items/${it.id}/report`, {}); },
  async poll() { if (this.local || !this.id) return null; const d = await api('GET', 'globes/' + this.id); const old = new Map(this.items.map(i => [i.id, JSON.stringify(i.d)])); const added = d.items.filter(i => !old.has(i.id)), changed = d.items.filter(i => old.has(i.id) && old.get(i.id) !== JSON.stringify(i.d)), gone = this.items.filter(i => !d.items.some(n => n.id === i.id)); const meta = JSON.stringify(d.meta) !== JSON.stringify(this.meta); this.items = d.items; this.meta = d.meta; return { added, changed, gone, meta }; } };
