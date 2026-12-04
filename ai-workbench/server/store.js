// 本地 JSON 存储：agents.json、config.json、conversations/<id>.json
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.convDir = path.join(dir, 'conversations');
    fs.mkdirSync(this.convDir, { recursive: true });
  }

  #readJson(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return fallback;
      throw new Error(`无法读取 ${file}：${e.message}`);
    }
  }

  #writeJson(file, data) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  }

  loadConfig() {
    const file = path.join(this.dir, 'config.json');
    const cfg = this.#readJson(file, {});
    if (!cfg.accessToken) {
      cfg.accessToken = crypto.randomBytes(18).toString('base64url');
      this.#writeJson(file, cfg);
    }
    return cfg;
  }

  loadAgents() {
    return this.#readJson(path.join(this.dir, 'agents.json'), null);
  }

  saveAgents(list) {
    this.#writeJson(path.join(this.dir, 'agents.json'), list);
  }

  loadConversations() {
    const out = [];
    for (const name of fs.readdirSync(this.convDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        out.push(JSON.parse(fs.readFileSync(path.join(this.convDir, name), 'utf8')));
      } catch (e) {
        console.warn(`跳过损坏的对话文件 ${name}：${e.message}`);
      }
    }
    return out;
  }

  saveConversation(conv) {
    if (!ID_RE.test(conv.id)) throw new Error('非法对话 id');
    this.#writeJson(path.join(this.convDir, `${conv.id}.json`), conv);
  }

  deleteConversation(id) {
    if (!ID_RE.test(id)) throw new Error('非法对话 id');
    fs.rmSync(path.join(this.convDir, `${id}.json`), { force: true });
  }
}
