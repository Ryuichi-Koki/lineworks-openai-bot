import { randomUUID } from "node:crypto";
import { freshState, prune, readBindings, type Binding, type State } from "./core.ts";

const PREFIX = "apexbrain:group-drafts:v1:";
export const CAS_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if (current or '') ~= ARGV[1] then return 0 end
for i = 2, #KEYS do if redis.call('EXISTS', KEYS[i]) == 1 then return 0 end end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
for i = 2, #KEYS do redis.call('SET', KEYS[i], '1', 'EX', 82800) end
return 1
`;
export const UNLOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;
type Command = (args: Array<string | number>) => Promise<unknown>;
export class DraftStore {
  private command: Command;
  constructor(command: Command) { this.command = command; }
  async bindings(): Promise<Binding[]> {
    const json = await this.command(["GET", `${PREFIX}bindings`]);
    if (json === null) return [];
    if (typeof json !== "string") throw new Error("Invalid binding registry");
    return readBindings(json);
  }
  async register(bindings: Binding[]): Promise<number> {
    const valid = readBindings(JSON.stringify(bindings));
    // The entire test registry expires at the earliest binding deadline.
    const ttl = valid.length ? Math.max(1, Math.min(...valid.map(b => b.expiresAt)) - Date.now()) : 1;
    await this.command(["SET", `${PREFIX}bindings`, JSON.stringify(valid), "PX", ttl]);
    return valid.length;
  }
  async read(key: string): Promise<State> {
    const value = await this.command(["GET", `${PREFIX}${key}`]);
    if (value === null) return freshState();
    if (typeof value !== "string") throw new Error("Invalid draft store result");
    return JSON.parse(value) as State;
  }
  async mutate<T>(key: string, change: (state: State, unseen: Set<string>) => T, eventIds: string[] = []): Promise<T> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const original = await this.command(["GET", `${PREFIX}${key}`]);
      if (original !== null && typeof original !== "string") throw new Error("Invalid draft store result");
      const state: State = original === null ? freshState() : JSON.parse(original as string);
      prune(state, Date.now());
      const distinct = [...new Set(eventIds)];
      const seen = distinct.length ? await this.command(["MGET", ...distinct.map(id => `${PREFIX}event:${key}:${id}`)]) : [];
      if (!Array.isArray(seen) || seen.length !== distinct.length) throw new Error("Invalid deduplication result");
      const unseen = distinct.filter((_, i) => seen[i] === null);
      if (distinct.length && !unseen.length) return change(state, new Set());
      const result = change(state, new Set(unseen));
      const ttl = Math.max(1, state.expiresAt - Date.now());
      const keys = [`${PREFIX}${key}`, ...unseen.map(id => `${PREFIX}event:${key}:${id}`)];
      const stored = await this.command(["EVAL", CAS_SCRIPT, keys.length, ...keys, original ?? "", JSON.stringify(state), ttl]);
      if (stored === 1) return result;
    }
    throw new Error("Draft store contention");
  }
  async lock(key: string): Promise<string | null> {
    const token = randomUUID();
    return await this.command(["SET", `${PREFIX}lock:${key}`, token, "NX", "EX", 90]) === "OK" ? token : null;
  }
  async unlock(key: string, token: string): Promise<void> {
    await this.command(["EVAL", UNLOCK_SCRIPT, 1, `${PREFIX}lock:${key}`, token]);
  }
}

export function redisDraftStore(): DraftStore {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token || new URL(url).protocol !== "https:") throw new Error("Draft Redis is not configured");
  return new DraftStore(async command => {
    const response = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(command), signal: AbortSignal.timeout(10000), cache: "no-store" });
    if (!response.ok) throw new Error("Draft Redis request failed");
    const body = await response.json() as { result?: unknown; error?: unknown };
    if (body.error || !("result" in body)) throw new Error("Draft Redis command failed");
    return body.result;
  });
}
