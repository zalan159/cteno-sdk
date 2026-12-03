/**
 * Owner-socket discovery.
 *
 * The daemon derives its host root from the app-data dir as a pure function
 * (its `local_host_root`): a 16-bit hash of the app-data path, rendered as
 * `.d%04x` next to it. The GUI computes it that way before spawning the daemon and the
 * CLI computes it that way before connecting; this module is the third
 * consumer of the same agreement, so it MUST NOT invent its own answer.
 *
 * Rust's `DefaultHasher` is SipHash-1-3 with zero keys and is explicitly NOT
 * a stable cross-version hash, so reimplementing it in JS would be a latent
 * break every toolchain bump. We instead SCAN for the socket files that
 * already exist under each `.d<hash>` host root
 * entries and connect to the one that answers — the socket file is the
 * daemon's own published artifact, which is the durable fact.
 *
 * `CTENO_HOST_ROOT` always wins, matching the daemon's own precedence.
 *
 * NOTE: `CtenoSession.open()` does NOT use this. It attaches to the SDK's own
 * bundled daemon and never to an installed Cteno app. This module stays for
 * tooling that deliberately wants to list the daemons on a machine (for
 * example to pick a `socketPath` explicitly).
 */
import { readdirSync, statSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';

/** A candidate owner endpoint: a Unix socket path or a Windows named pipe. */
export interface OwnerEndpoint {
  /** Absolute socket path / pipe name to hand to `connectNodeIpc`. */
  path: string;
  /** Host root this endpoint was found under, for diagnostics. */
  hostRoot: string;
  /** `dev` for `host.dev[-<edition>].sock`; everything else (`host.sock`, headless `host.host.sock`, …) is `release`. */
  kind: 'dev' | 'release';
}

/**
 * Windows pipe name of a host root. Mirrors the daemon's
 * `host_root_pipe_name`: FNV-1a 64 over the root normalised the way Windows
 * compares paths (`\` separators, no trailing separator, ASCII lower case).
 * Pipes share one machine-wide namespace, so the host root has to be in the
 * name exactly as a Unix socket lives inside it.
 */
export function hostRootPipeName(root: string, envTag = ''): string {
  let normalised = root.replace(/\//g, '\\');
  while (normalised.endsWith('\\')) normalised = normalised.slice(0, -1);
  normalised = normalised.replace(/[A-Z]/g, c => c.toLowerCase());
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(normalised, 'utf8')) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  const hex = hash.toString(16).padStart(16, '0');
  return envTag ? `\\\\.\\pipe\\cteno-host-${hex}-${envTag}` : `\\\\.\\pipe\\cteno-host-${hex}`;
}

/** Tags a desktop/headless daemon binds: dev, headless `host`, release. */
const WINDOWS_TAGS: Array<[string, OwnerEndpoint['kind']]> = [['dev', 'dev'], ['host', 'release'], ['', 'release']];

function windowsEndpoints(explicit: string | undefined): OwnerEndpoint[] {
  // Pipes are not files, but the host root is a real directory (it holds
  // host.lock / host.state.json), so the roots can be scanned like on Unix.
  const roots: string[] = [];
  if (explicit) {
    roots.push(explicit);
  } else {
    for (const parent of appDataParents()) {
      let entries: string[];
      try { entries = readdirSync(parent).sort(); } catch { continue; }
      for (const entry of entries) if (entry.startsWith('.d')) roots.push(join(parent, entry));
    }
  }
  return roots.flatMap(hostRoot =>
    WINDOWS_TAGS.map(([tag, kind]) => ({ path: hostRootPipeName(hostRoot, tag), hostRoot, kind })));
}

/** Default app-data parents per platform, matching the daemon's own layout. */
function appDataParents(): string[] {
  const home = homedir();
  switch (platform()) {
    case 'darwin':
      return [join(home, 'Library', 'Application Support')];
    case 'win32': {
      const appData = process.env.APPDATA;
      return appData ? [appData] : [];
    }
    default: {
      const xdg = process.env.XDG_DATA_HOME;
      return [xdg ?? join(home, '.local', 'share'), join(home, '.agents')];
    }
  }
}

/**
 * The daemon names its owner socket `host.sock` or `host.<tag>.sock`, where the
 * tag is its environment plus optional edition suffix: `dev` (development),
 * `host` (headless `cteno-host-cli serve`), `dev-<edition>`, `<edition>`.
 * `host.sock.public` is a different, authenticated listener and never matches.
 */
const OWNER_SOCKET = /^host(?:\.([A-Za-z0-9_-]+))?\.sock$/;

function socketsUnder(hostRoot: string): OwnerEndpoint[] {
  let names: string[];
  try { names = readdirSync(hostRoot).sort(); } catch { return []; }
  const found: OwnerEndpoint[] = [];
  for (const name of names) {
    const match = OWNER_SOCKET.exec(name);
    if (!match) continue;
    const tag = match[1] ?? '';
    const kind: OwnerEndpoint['kind'] = tag === 'dev' || tag.startsWith('dev-') ? 'dev' : 'release';
    const path = join(hostRoot, name);
    try {
      // A dead daemon can leave the inode behind, so presence is a candidate,
      // never a liveness claim. `connect` is the only real liveness test.
      if (statSync(path).isSocket()) found.push({ path, hostRoot, kind });
    } catch { /* Absent or unreadable: simply not a candidate. */ }
  }
  return found;
}

/**
 * List owner endpoints this process could try, most specific first.
 *
 * This never connects, never starts a daemon, and never picks for you. On
 * Windows it returns the conventional pipe name unconditionally, because a
 * named pipe is not a filesystem entry that can be scanned the same way.
 */
export function discoverOwnerEndpoints(): OwnerEndpoint[] {
  const explicit = process.env.CTENO_HOST_ROOT;
  if (platform() === 'win32') return windowsEndpoints(explicit);
  if (explicit) return socketsUnder(explicit);

  const found: OwnerEndpoint[] = [];
  for (const parent of appDataParents()) {
    let entries: string[];
    try { entries = readdirSync(parent); } catch { continue; }
    for (const entry of entries) {
      // Host roots are `.d<4-hex>` plus optional `-variant` (e.g. `.d7dda`,
      // `.d1234-beta`). Named e2e roots (`.e2everify`) share the prefix rule.
      if (!entry.startsWith('.')) continue;
      found.push(...socketsUnder(join(parent, entry)));
    }
  }
  // Dev sockets first: a developer running both wants the one they are editing.
  return found.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'dev' ? -1 : 1));
}
