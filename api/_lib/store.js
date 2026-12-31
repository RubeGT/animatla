// Minimal Upstash Redis REST client with an in-memory fallback for local testing.
// In production, UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set
// (Vercel functions are isolated and ephemeral, so memory mode is not persistent).

// Share memory across request handlers within the same process (`vercel dev` / tests).
const memory = {
  kv: new Map(),
  zsets: new Map(),
  sets: new Map(),
};

export class Store {
  constructor(cfg) {
    this.useRedis = Boolean(cfg.upstashUrl && cfg.upstashToken);
    this.url = cfg.upstashUrl;
    this.token = cfg.upstashToken;
    this.kv = memory.kv;
    this.zsets = memory.zsets;
    this.sets = memory.sets;
  }

  async command(cmd) {
    if (!this.useRedis) return this._memoryCommand(cmd);
    const res = await fetch(this.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(cmd),
    });
    if (!res.ok) {
      throw new Error(`Upstash ${cmd[0]} failed (${res.status}): ${await res.text()}`);
    }
    const data = await res.json();
    return data.result ?? null;
  }

  async pipeline(commands) {
    if (commands.length === 0) return [];
    if (!this.useRedis) return commands.map((cmd) => this._memoryCommand(cmd));
    const res = await fetch(`${this.url}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(commands),
    });
    if (!res.ok) {
      throw new Error(`Upstash pipeline failed (${res.status}): ${await res.text()}`);
    }
    const data = await res.json();
    return Array.isArray(data) ? data.map((entry) => entry.result ?? null) : [];
  }

  async get(key) {
    return this.command(['GET', key]);
  }

  async getJson(key) {
    const raw = await this.get(key);
    if (raw == null) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async set(key, value) {
    return this.command(['SET', key, value]);
  }

  async setJson(key, value) {
    return this.command(['SET', key, JSON.stringify(value)]);
  }

  async del(key) {
    return this.command(['DEL', key]);
  }

  async zadd(key, score, member) {
    return this.command(['ZADD', key, score, member]);
  }

  async zrange(key, start, stop) {
    return (await this.command(['ZRANGE', key, start, stop])) || [];
  }

  async sadd(key, member) {
    return this.command(['SADD', key, member]);
  }

  async smembers(key) {
    return (await this.command(['SMEMBERS', key])) || [];
  }

  _memoryCommand(cmd) {
    const [name, ...args] = cmd;
    switch (String(name).toUpperCase()) {
      case 'GET':
        return this.kv.has(args[0]) ? this.kv.get(args[0]) : null;
      case 'KEYS': {
        const prefix = String(args[0]).replace(/\*+$/, '');
        return [...this.kv.keys()].filter((k) => k.startsWith(prefix));
      }
      case 'SET':
        this.kv.set(args[0], String(args[1]));
        return 'OK';
      case 'DEL': {
        let removed = 0;
        for (const key of args) {
          if (this.kv.delete(key)) removed++;
          if (this.zsets.delete(key)) removed++;
          if (this.sets.delete(key)) removed++;
        }
        return removed;
      }
      case 'ZADD': {
        let set = this.zsets.get(args[0]);
        if (!set) {
          set = new Map();
          this.zsets.set(args[0], set);
        }
        const existed = set.has(args[2]);
        set.set(args[2], Number(args[1]));
        return existed ? 0 : 1;
      }
      case 'ZRANGE': {
        const set = this.zsets.get(args[0]);
        if (!set) return [];
        const entries = [...set.entries()].sort((a, b) =>
          a[1] - b[1] || String(a[0]).localeCompare(String(b[0])),
        );
        const start = args[1] < 0 ? Math.max(0, entries.length + args[1]) : args[1];
        const stop = args[2] < 0 ? entries.length + args[2] : args[2];
        return entries.slice(start, stop + 1).map(([member]) => member);
      }
      case 'SADD': {
        let set = this.sets.get(args[0]);
        if (!set) {
          set = new Set();
          this.sets.set(args[0], set);
        }
        const existed = set.has(args[1]);
        set.add(args[1]);
        return existed ? 0 : 1;
      }
      case 'SMEMBERS':
        return [...(this.sets.get(args[0]) || [])];
      default:
        throw new Error(`Unsupported memory store command: ${name}`);
    }
  }
}
