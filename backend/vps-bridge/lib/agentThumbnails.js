/**
 * Browser screenshots and PDFs shown in an agent's reply.
 *
 * Cerveau stores what the agent's browser captures in two places: the tenant's own
 * folder, and `agents/<agent>/workspace/uploads/<sha256>.png`, which ALL tenants of
 * that agent share. A file in the shared folder says nothing about whose it is, so it
 * is only published when Cerveau lists it in the turn's `files` (what the turn's tools
 * really produced), or when this turn's output names it AND it was written during this
 * turn. Never pick a shared file by "newest" or "recent" alone.
 *
 * Published pictures get a random id: the endpoint that serves them checks that the
 * viewer is signed in, not who the picture belongs to. PDFs go in a folder named after
 * their owner, and the backend only looks in the folder of the user who asks.
 */
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const dns = require('node:dns');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { isDeniedIp } = require('./guardedHttps');

const CERVEAU_DIR = () => process.env.CERVEAU_DATA_DIR || '/home/ubuntu/.zeroclaw-cerveau';
const THUMBS_DIR = () => process.env.AGENT_THUMBS_DIR || '/home/ubuntu/AVRY-V2-Main/obscura-thumbs';
const CAPTURE_TIMEOUT_MS = 10000;
/** File times can be a little older than the clock reading taken at the start of the turn. */
const CLOCK_SLACK_MS = 1000;

const ABSOLUTE_REF = /\/[^\s"'`)]+\.png/gi;
const SHARED_REF = /uploads\/([0-9a-f]{64}\.png)/gi;
const SHARED_NAME = /^[0-9a-f]{64}\.png$/i;
const PRODUCED_NAME = /^[0-9a-f]{64}\.(png|pdf)$/;
const SAFE_SEGMENT = /^[A-Za-z0-9_-]+$/;
const PAGE_URL = /https?:\/\/[^\s"'`<>)]+/i;

/**
 * `text` with the internal name of each produced file ("uploads/<sha256>.pdf", with or
 * without its server path) replaced by a plain one. Web addresses are left alone.
 * The dashboard has the same rule in lib/sandboxArtifacts.ts.
 */
function hideServerPaths(text) {
  return text.replace(/[^\s"'`()[\]<>*]+/g, (word) => {
    const m = /(?:^|[/:])[0-9a-f]{64}\.([a-z0-9]{1,5})([.,;:!?]*)$/i.exec(word);
    if (!m || word.includes('://')) return word;
    const labelEnd = word.lastIndexOf(':', m.index) + 1;
    const before = word.slice(labelEnd, m.index + 1);
    if (before.includes('/') && !/(?:^|\/)uploads\/$/i.test(before)) return word;
    const ext = m[1].toLowerCase();
    return `${word.slice(0, labelEnd)}${/^(png|jpe?g|webp|gif)$/.test(ext) ? 'image' : 'document'}.${ext}${m[2]}`;
  });
}

/** The first web address in the user's message, else in the reply so far, without trailing punctuation. */
function findPageUrl(userText, replyText) {
  const m = (userText || '').match(PAGE_URL) || (replyText || '').match(PAGE_URL);
  return m ? m[0].replace(/[.,;:!?]+$/, '') : null;
}

/** True only for an http(s) URL whose host is, and resolves only to, public addresses. */
async function isPublicPageUrl(url, lookup = dns.promises.lookup) {
  let parts;
  try { parts = new URL(url); } catch { return false; }
  if (!['http:', 'https:'].includes(parts.protocol) || parts.username || parts.password) return false;
  const host = parts.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) return !isDeniedIp(host);
  try {
    const addresses = await lookup(host, { all: true });
    return addresses.length > 0 && addresses.every((a) => !isDeniedIp(a.address));
  } catch {
    return false;
  }
}

/** Open `url` in a throwaway browser (no cookies) and return the PNG, or null. */
function screenshot(url) {
  return new Promise((resolve) => {
    const child = spawn(path.join(CERVEAU_DIR(), 'mcp-tools/obscura/obscura'), ['mcp', '--stealth'], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let settled = false;
    const done = (png) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolve(png);
    };
    const timer = setTimeout(() => done(null), CAPTURE_TIMEOUT_MS);
    const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    const onMessage = (msg) => {
      if (msg.id === 1) {
        send({ method: 'notifications/initialized' });
        send({ id: 2, method: 'tools/call', params: { name: 'browser_navigate', arguments: { url, waitUntil: 'domcontentloaded' } } });
      } else if (msg.id === 2) {
        // A refused or failed page has nothing worth showing.
        if (msg.error || (msg.result && msg.result.isError)) return done(null);
        send({ id: 3, method: 'tools/call', params: { name: 'browser_capture', arguments: {} } });
      } else if (msg.id === 3) {
        const image = ((msg.result && msg.result.content) || []).find((c) => c.type === 'image' && c.data);
        done(image ? Buffer.from(image.data, 'base64') : null);
      }
    };
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        try { if (line) onMessage(JSON.parse(line)); } catch { /* not a protocol line */ }
      }
    });
    child.stdin.on('error', () => done(null));
    child.on('error', () => done(null));
    child.on('exit', () => done(null));
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'vps-bridge', version: '1.0' } } });
  });
}

/**
 * The thumbnails of ONE agent turn. Create it when the turn starts. Each method returns
 * the URLs it newly published, so nothing is shown twice.
 */
function createTurnThumbnails(ctx, { startedAt = Date.now(), takeScreenshot = screenshot, lookup } = {}) {
  const root = CERVEAU_DIR();
  const tenantDir = SAFE_SEGMENT.test(ctx.user_id || '') ? path.join(root, 'tenant-workspaces', ctx.user_id) : null;
  // Some agents run the browser through leads_qualifier's workspace.
  const sharedDirs = [...new Set([ctx.agent_type, 'leads_qualifier'])]
    .filter((agent) => SAFE_SEGMENT.test(agent || ''))
    .map((agent) => path.join(root, 'agents', agent, 'workspace', 'uploads'));
  const published = new Map(); // source file or page URL -> thumbnail URL
  const pictures = new Set(); // content of the pictures already published
  const documents = new Set(); // PDFs already published

  const isFromThisTurn = (file) => fs.statSync(file).mtimeMs >= startedAt - CLOCK_SLACK_MS;

  /** `file` with links resolved, if this turn may show it; else null. */
  function allowedFile(file) {
    let real;
    try { real = fs.realpathSync(file); } catch { return null; }
    const inside = (dir) => {
      try { return real.startsWith(fs.realpathSync(dir) + path.sep); } catch { return false; }
    };
    if (tenantDir && inside(tenantDir)) return real;
    if (SHARED_NAME.test(path.basename(real)) && sharedDirs.some(inside) && isFromThisTurn(real)) return real;
    return null;
  }

  function publish(source, read) {
    if (published.has(source)) return [];
    const png = read();
    // The page preview and the agent's own capture are often the same picture.
    const digest = crypto.createHash('sha256').update(png).digest('hex');
    if (pictures.has(digest)) return [];
    const id = crypto.randomUUID();
    fs.mkdirSync(THUMBS_DIR(), { recursive: true });
    fs.writeFileSync(path.join(THUMBS_DIR(), `${id}.png`), png);
    pictures.add(digest);
    const url = `/api/v1/sandbox/thumbnails/${id}`;
    published.set(source, url);
    return [url];
  }

  /** A PDF only its owner can download. Only the Console can offer that download. */
  function publishPdf(real) {
    if (documents.has(real) || ctx.channel !== 'console' || !SAFE_SEGMENT.test(ctx.user_id || '')) return [];
    const id = crypto.randomUUID();
    const dir = path.join(THUMBS_DIR(), 'files', ctx.user_id);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(real, path.join(dir, `${id}.pdf`));
    documents.add(real);
    return [`/api/v1/sandbox/artifacts/${id}`];
  }

  /** `file` with links resolved, if it is a produced file in some agent's upload folder; else null. */
  function producedFile(file) {
    try {
      const real = fs.realpathSync(file);
      const [agent, ...rest] = path.relative(fs.realpathSync(path.join(root, 'agents')), real).split(path.sep);
      const inUploads = SAFE_SEGMENT.test(agent) && rest.length === 3 && rest[0] === 'workspace' && rest[1] === 'uploads';
      return inUploads && PRODUCED_NAME.test(rest[2]) ? real : null;
    } catch {
      return null;
    }
  }

  const publishFile = (file) => {
    try {
      const real = allowedFile(file);
      return real ? publish(real, () => fs.readFileSync(real)) : [];
    } catch (e) {
      console.error('[agent-thumbnail] failed:', e.message);
      return [];
    }
  };

  return {
    get count() { return published.size; },

    /**
     * Files Cerveau says this turn's tools produced. An identical file is stored only
     * once, so it can be older than the turn: its date must not matter here.
     */
    fromFiles(files) {
      if (!Array.isArray(files)) return [];
      return files.flatMap((f) => {
        const real = f && typeof f.path === 'string' ? producedFile(f.path) : null;
        if (!real) return [];
        try {
          return real.endsWith('.pdf') ? publishPdf(real) : publish(real, () => fs.readFileSync(real));
        } catch (e) {
          console.error('[agent-file] failed:', e.message);
          return [];
        }
      });
    },

    /** Screenshots this turn's output names. */
    fromText(text) {
      if (typeof text !== 'string') return [];
      const shared = [...text.matchAll(SHARED_REF)].map((m) => m[1]);
      const files = [
        ...(text.match(ABSOLUTE_REF) || []),
        ...sharedDirs.flatMap((dir) => shared.map((name) => path.join(dir, name))),
      ];
      return files.flatMap(publishFile);
    },

    /** Screenshots saved to the tenant's own browsing folder during this turn. */
    fromTenantFolder() {
      if (!tenantDir) return [];
      const dir = path.join(tenantDir, 'browsing');
      try {
        return fs.readdirSync(dir)
          .filter((name) => name.endsWith('.png') && isFromThisTurn(path.join(dir, name)))
          .flatMap((name) => publishFile(path.join(dir, name)));
      } catch {
        return []; // no browsing folder yet
      }
    },

    /** A fresh screenshot of the page the turn is about. Public addresses only. */
    async fromPage(url) {
      if (!url || published.has(url) || !(await isPublicPageUrl(url, lookup))) return [];
      const png = await takeScreenshot(url);
      if (!png) return [];
      try {
        return publish(url, () => png);
      } catch (e) {
        console.error('[agent-thumbnail] failed:', e.message);
        return [];
      }
    },
  };
}

module.exports = { createTurnThumbnails, findPageUrl, hideServerPaths, isPublicPageUrl };
