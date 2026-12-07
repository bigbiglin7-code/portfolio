// 上传的文件（附件）：存在 data/uploads/<日期>/<随机>-<文件名>，消息里只记 id。
// 各 agent 拿附件的方式不同：
// - 软件本体 / 命令行（Claude Code、dsh、Antigravity……）：告诉它本机路径，它自己用读文件工具读
// - 各家 API：文字文件把内容放进消息，图片（和 Claude 的 PDF）直接发过去
// - WhatsApp（Muse）：作为图片 / 文件发过去
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

export const MAX_UPLOAD = 200 * 1024 * 1024; // 单个文件上限
const INLINE_TEXT_MAX = 200 * 1024; // 发给 API 时，文字文件最多放这么多进消息
const INLINE_BIN_MAX = 20 * 1024 * 1024; // 图片、PDF 最多这么大才直接发给 API
const ID_RE = /^(\d{8})\/([0-9a-f]{8}-[^/\\]{1,160})$/;

const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
  '.html': 'text/html', '.htm': 'text/html', '.xml': 'application/xml', '.yml': 'text/yaml', '.yaml': 'text/yaml',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.zip': 'application/zip',
};
// 当文字处理的扩展名（代码、配置、日志……）
const TEXT_EXT = new Set(['.txt', '.md', '.csv', '.tsv', '.json', '.xml', '.yml', '.yaml', '.log', '.ini', '.toml', '.html', '.htm', '.css',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.kt', '.c', '.h', '.cpp', '.cs', '.rb', '.php', '.sh', '.ps1', '.bat', '.sql', '.svg']);

export function guessMime(name, given = '') {
  const g = String(given).split(';')[0].trim().toLowerCase();
  if (g && g !== 'application/octet-stream') return g;
  return MIME_BY_EXT[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
}

// 文件名里不能出现路径和 Windows 不认的字符
export function safeName(name) {
  const base = path.basename(String(name ?? '').replace(/\\/g, '/')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  return (base || '文件').slice(-120);
}

export function isText(file) {
  return file.mime.startsWith('text/') || ['application/json', 'application/xml'].includes(file.mime) || TEXT_EXT.has(path.extname(file.name).toLowerCase());
}

export function formatSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export class Uploads {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'uploads');
  }

  // 把请求体（文件原始内容）存下来
  async save(req, name, mime) {
    const fname = safeName(name);
    const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    const id = `${day}/${crypto.randomBytes(4).toString('hex')}-${fname}`;
    const file = path.join(this.dir, day, id.slice(9));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let size = 0;
    const limit = new Transform({
      transform(chunk, _enc, cb) {
        size += chunk.length;
        if (size > MAX_UPLOAD) return cb(Object.assign(new Error(`文件太大（上限 ${formatSize(MAX_UPLOAD)}）`), { status: 413 }));
        cb(null, chunk);
      },
    });
    try {
      await pipeline(req, limit, fs.createWriteStream(file));
    } catch (e) {
      fs.rmSync(file, { force: true });
      throw e;
    }
    if (!size) {
      fs.rmSync(file, { force: true });
      throw Object.assign(new Error('文件是空的'), { status: 400 });
    }
    return { id, name: fname, size, mime: guessMime(fname, mime) };
  }

  // id → 文件信息（只认 uploads 目录里真实存在的文件）
  get(id) {
    const m = ID_RE.exec(String(id ?? ''));
    const file = m && path.resolve(this.dir, m[1], m[2]);
    if (!file || !file.startsWith(this.dir + path.sep) || !fs.existsSync(file)) throw Object.assign(new Error('附件不存在，重新上传一次'), { status: 400 });
    const name = m[2].slice(9);
    return { id: m[0], name, size: fs.statSync(file).size, mime: guessMime(name), path: file };
  }
}

// 给软件本体 / 命令行看的附件说明：本机路径，让它自己读
export function fileNote(files = []) {
  if (!files.length) return '';
  return `\n\n[附件] 下面这些文件在这台电脑上，需要的话直接读取：\n${files.map((f) => `- ${f.name}（${formatSize(f.size)}）：${f.path}`).join('\n')}`;
}

// 消息文字 + 附件说明
export function textOf(m) {
  return `${String(m?.content ?? '')}${fileNote(m?.files)}`.trim();
}

// 发给 API 的附件：图片 / PDF 读成 base64，文字文件读成文字，其余只给名字
export function fileParts(files = []) {
  return files.map((f) => {
    if (f.mime.startsWith('image/') && f.size <= INLINE_BIN_MAX && ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(f.mime)) {
      return { kind: 'image', name: f.name, mime: f.mime, data: fs.readFileSync(f.path).toString('base64') };
    }
    if (f.mime === 'application/pdf' && f.size <= INLINE_BIN_MAX) {
      return { kind: 'pdf', name: f.name, mime: f.mime, data: fs.readFileSync(f.path).toString('base64') };
    }
    if (isText(f)) {
      const buf = fs.readFileSync(f.path);
      const cut = buf.length > INLINE_TEXT_MAX;
      return { kind: 'text', name: f.name, text: buf.subarray(0, INLINE_TEXT_MAX).toString('utf8') + (cut ? '\n…（太长，后面截掉了）' : '') };
    }
    return { kind: 'other', name: f.name, mime: f.mime, size: f.size };
  });
}

export function textFileBlock(p) {
  return `[附件：${p.name}]\n\`\`\`\n${p.text}\n\`\`\``;
}

export function otherFileNote(p) {
  return `[附件：${p.name}（${p.mime}，${formatSize(p.size)}）这种文件没法直接发给这个 API，只告诉你有这个文件]`;
}
