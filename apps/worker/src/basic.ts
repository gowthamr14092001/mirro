import { votesOf } from '@mirro/shared';
import type { Diagram } from '@mirro/shared';
import type { Engine, Issue } from './engine.ts';

/**
 * Plain rules, no model. Used when no API key is set, the daily budget is spent or the model is
 * unreachable, and in tests. Results carry engine "basic" and the interface says so.
 */
const STOP = new Set(`a an and are as at be been but by can could did do does for from get had has have how i if in into is it its
just me more my need needs no not of on or our should so some than that the their them then there they this to too up us was we were
what when which who will with would you your very really`.split(/\s+/));

const words = (s: string): string[] => [...new Set((s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
  .filter((w) => !STOP.has(w)).map((w) => w.replace(/(ing|ed|es|s)$/, '') || w))];
const title = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export const basicEngine: Engine = {
  name: 'basic',
  async cluster(notes) {
    const left = new Map(notes.map((n) => [n.id, new Set(words(n.text))]));
    const themes: { label: string; ids: string[] }[] = [];
    // Repeatedly take the word shared by most remaining notes.
    while (left.size && themes.length < 6) {
      const count = new Map<string, number>();
      for (const set of left.values()) for (const w of set) count.set(w, (count.get(w) ?? 0) + 1);
      const best = [...count].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0];
      if (!best || best[1] < 2) break;
      const ids = [...left].filter(([, set]) => set.has(best[0])).map(([id]) => id);
      ids.forEach((id) => left.delete(id));
      const original = notes.find((n) => n.id === ids[0])!.text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu)?.find((w) => w.startsWith(best[0]));
      themes.push({ label: title(original ?? best[0]), ids });
    }
    if (left.size) themes.push({ label: themes.length ? 'Other' : 'Ungrouped', ids: [...left.keys()] });
    return themes;
  },

  async diagram(prompt): Promise<Diagram> {
    // "A -> B -> C", one chain per line, is drawn exactly as written.
    const chains = prompt.split('\n').map((l) => l.split(/\s*(?:->|→)\s*/).map((s) => s.trim()).filter(Boolean)).filter((c) => c.length > 1);
    if (chains.length) {
      const names = [...new Set(chains.flat())];
      return {
        title: 'Diagram',
        nodes: names.map((n) => ({ id: n, label: n.slice(0, 80), kind: /db|database|cache|store|redis|postgres/i.test(n) ? 'store' : 'service' })),
        edges: chains.flatMap((c) => c.slice(1).map((to, i) => ({ from: c[i]!, to, label: '' }))),
      };
    }
    const subject = prompt.replace(/^.*?\b(?:architecture|diagram|design|flow)\s+(?:of|for)\s+(?:an?\s+|the\s+)?/i, '').replace(/[.?!]+$/, '').slice(0, 60);
    return {
      title: `${title(subject)}: starting point`,
      nodes: [
        { id: 'client', label: 'Client', kind: 'actor' }, { id: 'lb', label: 'Load balancer', kind: 'service' },
        { id: 'api', label: `${title(subject)} service`, kind: 'service' }, { id: 'cache', label: 'Cache', kind: 'store' },
        { id: 'db', label: 'Database', kind: 'store' }, { id: 'queue', label: 'Queue', kind: 'store' },
        { id: 'worker', label: 'Background worker', kind: 'service' },
      ],
      edges: [
        { from: 'client', to: 'lb', label: 'HTTPS' }, { from: 'lb', to: 'api', label: '' }, { from: 'api', to: 'cache', label: 'hot reads' },
        { from: 'api', to: 'db', label: 'reads, writes' }, { from: 'api', to: 'queue', label: 'events' }, { from: 'queue', to: 'worker', label: '' },
      ],
    };
  },

  async summary(objects) {
    const frames = objects.filter((o) => o.type === 'frame');
    const notes = objects.filter((o) => o.type !== 'frame' && o.type !== 'connector' && o.text.trim());
    const top = notes.filter((n) => votesOf(n)).sort((a, b) => votesOf(b) - votesOf(a)).slice(0, 3);
    const points = frames.slice(0, 5).map((f) => {
      const inside = notes.filter((n) => n.x + n.w / 2 > f.x && n.x + n.w / 2 < f.x + f.w && n.y + n.h / 2 > f.y && n.y + n.h / 2 < f.y + f.h);
      return `${f.text || 'Untitled frame'}: ${inside.length} ${inside.length === 1 ? 'item' : 'items'}${inside[0] ? `, such as "${inside[0].text.split('\n')[0]!.slice(0, 80)}"` : ''}`;
    });
    if (!points.length) points.push(...notes.slice(0, 5).map((n) => n.text.split('\n')[0]!.slice(0, 120)));
    if (top.length) points.unshift(`Most votes: ${top.map((n) => `"${n.text.split('\n')[0]!.slice(0, 60)}" (${votesOf(n)})`).join(', ')}`);
    const actions = notes.filter((n) => /\b(todo|action|must|should|need to|follow up|fix|try|schedule|owner)\b|@\w/i.test(n.text)).slice(0, 9)
      .map((n) => ({ task: n.text.replace(/@\w+/g, '').trim().slice(0, 200), owner: /@(\w+)/.exec(n.text)?.[1] ?? '' }));
    return { title: 'Board summary', points, actions };
  },

  async critique(objects) {
    const links = objects.filter((o) => o.type === 'connector');
    return objects.filter((o) => (o.type === 'rect' || o.type === 'ellipse') && o.text.trim()).flatMap((o): Issue[] => {
      const degree = links.filter((l) => l.from === o.id || l.to === o.id).length;
      if (!degree) return [{ objectId: o.id, severity: 'low', comment: `"${o.text.split('\n')[0]}" is not connected to anything. Show what calls it or what it depends on.` }];
      if (degree >= 3 && !/cache|replica|cluster/i.test(o.text)) {
        return [{ objectId: o.id, severity: 'medium', comment: `${degree} connections run through "${o.text.split('\n')[0]}", so its failure stops all of them. Say how it is replicated or how callers behave when it is down.` }];
      }
      return [];
    }).slice(0, 7);
  },
};
