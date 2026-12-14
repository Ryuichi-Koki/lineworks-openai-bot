import { randomUUID } from "node:crypto";
import { bindingKey, freshState, prune, readBindings, type Binding, type State } from "./core.ts";

const PREFIX = "apexbrain:group-drafts:v1:";
export const TEST_SESSION_KEY = `${PREFIX}live-test`;
export const TEST_GUARD_KEY = `${PREFIX}live-test-guard`;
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
export const GUARDED_CAS_SCRIPT = `
if redis.call('GET', KEYS[#KEYS]) ~= ARGV[4] then return -1 end
local current = redis.call('GET', KEYS[1])
if (current or '') ~= ARGV[1] then return 0 end
for i = 2, #KEYS-1 do if redis.call('EXISTS', KEYS[i]) == 1 then return 0 end end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
for i = 2, #KEYS-1 do redis.call('SET', KEYS[i], '1', 'PX', ARGV[3]) end
return 1
`;
export const START_TEST_SCRIPT = `
if redis.call('EXISTS',KEYS[1]) == 1 then return 0 end
redis.call('SET',KEYS[1],ARGV[1],'PX',ARGV[3])
redis.call('SET',KEYS[2],ARGV[2],'PX',ARGV[3])
return 1
`;
export const UPDATE_TEST_SCRIPT = `
if redis.call('GET',KEYS[2]) ~= ARGV[3] then return -1 end
if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET',KEYS[1],ARGV[2],'PX',ARGV[4])
return 1
`;
export const REGISTER_TEST_SCRIPT = `
if redis.call('GET',KEYS[2]) ~= ARGV[2] then return -1 end
redis.call('SET',KEYS[1],ARGV[1],'PX',ARGV[3])
return 1
`;
export const STOP_TEST_SCRIPT = `
local current = redis.call('GET',KEYS[1])
redis.call('DEL',KEYS[1],KEYS[2],KEYS[3])
return current
`;
type Command = (args: Array<string | number>) => Promise<unknown>;
type Guard = { id: string; expiresAt: number };
export class DraftStore {
  private command: Command;
  private guard?: Guard;
  constructor(command: Command, guard?: Guard) { this.command = command; this.guard = guard; }
  guarded(guard: Guard) { return new DraftStore(this.command, guard); }
  async testSession(): Promise<string | null> {
    const value = await this.command(["GET", TEST_SESSION_KEY]);
    if (value !== null && typeof value !== "string") throw new Error("Invalid test session");
    return value;
  }
  async startTest(json: string, guard: Guard): Promise<boolean> {
    return await this.command(["EVAL", START_TEST_SCRIPT, 2, TEST_SESSION_KEY, TEST_GUARD_KEY, json, guard.id, Math.max(1, guard.expiresAt - Date.now())]) === 1;
  }
  async updateTest(original: string, json: string, guard: Guard): Promise<number> {
    return Number(await this.command(["EVAL", UPDATE_TEST_SCRIPT, 2, TEST_SESSION_KEY, TEST_GUARD_KEY, original, json, guard.id, Math.max(1, guard.expiresAt - Date.now())]));
  }
  async stopTest(): Promise<string | null> {
    const json = await this.command(["EVAL", STOP_TEST_SCRIPT, 3, TEST_SESSION_KEY, TEST_GUARD_KEY, `${PREFIX}bindings`]);
    if (json !== null && typeof json !== "string") throw new Error("Invalid test session");
    return json;
  }
  async erase(b: Binding): Promise<void> { await this.command(["DEL", `${PREFIX}${bindingKey(b)}`, `${PREFIX}lock:${bindingKey(b)}`]); }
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
    if (this.guard) {
      if (await this.command(["EVAL", REGISTER_TEST_SCRIPT, 2, `${PREFIX}bindings`, TEST_GUARD_KEY, JSON.stringify(valid), this.guard.id, Math.max(1, Math.min(ttl, this.guard.expiresAt - Date.now()))]) !== 1) throw new Error("Test session stopped");
    } else await this.command(["SET", `${PREFIX}bindings`, JSON.stringify(valid), "PX", ttl]);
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
      if (this.guard) state.expiresAt = Math.min(state.expiresAt, this.guard.expiresAt);
      prune(state, Date.now());
      const distinct = [...new Set(eventIds)];
      const seen = distinct.length ? await this.command(["MGET", ...distinct.map(id => `${PREFIX}event:${key}:${id}`)]) : [];
      if (!Array.isArray(seen) || seen.length !== distinct.length) throw new Error("Invalid deduplication result");
      const unseen = distinct.filter((_, i) => seen[i] === null);
      if (distinct.length && !unseen.length) return change(state, new Set());
      const result = change(state, new Set(unseen));
      if (this.guard && this.guard.expiresAt <= Date.now()) throw new Error("Test session expired");
      const ttl = Math.max(1, state.expiresAt - Date.now());
      const keys = [`${PREFIX}${key}`, ...unseen.map(id => `${PREFIX}event:${key}:${id}`)];
      if (this.guard) keys.push(TEST_GUARD_KEY);
      const stored = await this.command(["EVAL", this.guard ? GUARDED_CAS_SCRIPT : CAS_SCRIPT, keys.length, ...keys, original ?? "", JSON.stringify(state), ttl, ...(this.guard ? [this.guard.id] : [])]);
      if (stored === -1) throw new Error("Test session stopped");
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
