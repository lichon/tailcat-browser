// tailcat client: DERP WebSocket + WireGuard + userspace TCP.
import { parseTCAddr, pickRegion, derpNodeURL } from "./addr.js";
import { DerpClient } from "./derp.js";
import { WireguardTunnel } from "./wireguard.js";
import { TCPStack } from "./tcp.js";
import { x25519GenerateKeyPair } from "./crypto.js";

const te = new TextEncoder();

const mapCache = new Map();

async function loadDERPMap(mapURL) {
  if (!mapCache.has(mapURL)) {
    const p = fetch(mapURL).then((resp) => {
      if (!resp.ok) throw new Error(`DERP map: ${resp.status}`);
      return resp.json();
    }).catch((err) => {
      mapCache.delete(mapURL);
      throw err;
    });
    mapCache.set(mapURL, p);
  }
  return mapCache.get(mapURL);
}

export function tcAddrForKey(pub) {
  const out = new Uint8Array(16);
  out.set([0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0], 0);
  out.set(pub.subarray(0, 10), 6);
  return out;
}

function bytesStartWith(bytes, prefix) {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (bytes[i] !== prefix[i]) return false;
  return true;
}

const MEOW_MAGIC = new Uint8Array([0x6d, 0x65, 0x6f, 0x77]); // "meow"

function isMeowPacket(pkt) {
  return pkt.length >= 5 && bytesStartWith(pkt, MEOW_MAGIC);
}

function isMeowedPacket(pkt) {
  return pkt.length >= 5 && bytesStartWith(pkt, MEOW_MAGIC) && pkt[4] === 0x02;
}

function encodeMeowPing(nodePub, discoPub) {
  const out = new Uint8Array(4 + 1 + 32 + 32);
  out.set(MEOW_MAGIC, 0);
  out[4] = 0x01;
  out.set(nodePub, 5);
  out.set(discoPub, 37);
  return out;
}

export class TailcatClient {
  constructor({ addr, derpMapURL, derpMap, verbose, wsFactory, log }) {
    this.addrText = String(addr || "");
    this.ci = parseTCAddr(this.addrText);
    this.derpMapURL = derpMapURL || "";
    this.providedDERPMap = derpMap || null;
    this.verbose = !!verbose;
    this.wsFactory = wsFactory;
    this.log = log || ((...args) => { if (this.verbose) console.log("[tailcat]", ...args); });

    this.nodeKey = x25519GenerateKeyPair();
    this.discoKey = x25519GenerateKeyPair();
    this.localAddr = tcAddrForKey(this.nodeKey.publicKey);
    this.remoteAddr = tcAddrForKey(this.ci.serverPublic);

    this.derp = null;
    this.wg = null;
    this.tcp = null;
    this.derpConnectPromise = null;
    this.sessionPromise = null;
    this.rekeyTimer = null;
    this.meowWaiters = [];
    this.meowedOnce = false;
    this.closed = false;
    this.failedError = null;
  }

  info() {
    let regionID = this.ci.regionID;
    let regionHost = "";
    if (this.ci.regions.length) {
      regionID = 0;
      regionHost = this.ci.regions[0].Nodes[0]?.HostName || "";
    }
    return { regionID, regionHost };
  }

  async resolveRegionNode() {
    let dm = this.providedDERPMap;
    if (!this.ci.regions.length) {
      if (!dm) {
        if (!this.derpMapURL) throw new Error("derpMapURL is required");
        dm = await loadDERPMap(this.derpMapURL);
      }
    }
    const region = pickRegion(this.ci, dm);
    if (!region.Nodes || !region.Nodes.length) throw new Error("DERP region has no nodes");
    return region.Nodes[0];
  }

  async ensureDerp() {
    if (this.closed) throw this.failedError || new Error("client closed");
    if (this.derp && this.derp.connected && !this.derp.closed) return this.derp;
    if (this.derpConnectPromise) return this.derpConnectPromise;
    this.derpConnectPromise = (async () => {
      const node = await this.resolveRegionNode();
      const url = derpNodeURL(node);
      this.log("connecting derp", url);
      const derp = new DerpClient({
        url,
        privateKey: this.nodeKey.privateKey,
        publicKey: this.nodeKey.publicKey,
        wsFactory: this.wsFactory,
        log: this.log,
        onPacket: (src, pkt) => this._onDerpPacket(src, pkt),
        onClose: () => this._onDerpClose(),
      });
      this.derp = derp;
      try {
        await derp.connect();
      } catch (err) {
        if (this.derp === derp) this.derp = null;
        throw err;
      }
      this.log("derp connected to", url);
      return derp;
    })().finally(() => {
      this.derpConnectPromise = null;
    });
    return this.derpConnectPromise;
  }

  _onDerpPacket(src, pkt) {
    // Only accept packets from the tailcat server node key.
    if (src.length !== 32) return;
    for (let i = 0; i < 32; i++) {
      if (src[i] !== this.ci.serverPublic[i]) return;
    }
    if (isMeowPacket(pkt)) {
      if (isMeowedPacket(pkt)) {
        this.meowedOnce = true;
        for (const w of this.meowWaiters.splice(0)) w.resolve();
      }
      return;
    }
    if (this.wg) this.wg.handlePacket(pkt);
  }

  _onDerpClose() {
    if (this.closed) return;
    this.closed = true;
    this._fail(new Error("DERP connection closed"));
    for (const [k, v] of dialClients) {
      if (v === this) dialClients.delete(k);
    }
  }

  _fail(err) {
    this.failedError = err;
    for (const w of this.meowWaiters.splice(0)) w.reject(err);
    this.sessionPromise = null;
    if (this.wg) this.wg.close();
    if (this.tcp) this.tcp.close();
  }

  async ping(timeoutMs = 10000) {
    await this.ensureDerp();
    const started = performance.now();
    const ping = encodeMeowPing(this.nodeKey.publicKey, this.discoKey.publicKey);
    return new Promise((resolve, reject) => {
      let done = false;
      let timer = null;
      const finish = (err, latency) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(resend);
        const idx = this.meowWaiters.indexOf(waiter);
        if (idx >= 0) this.meowWaiters.splice(idx, 1);
        if (err) reject(err);
        else resolve(latency);
      };
      const waiter = {
        resolve: () => finish(null, performance.now() - started),
        reject: (err) => finish(err),
      };
      this.meowWaiters.push(waiter);
      const send = () => {
        try {
          this.derp?.sendPacket(this.ci.serverPublic, ping);
        } catch {}
      };
      send();
      const resend = setInterval(send, 1000);
      timer = setTimeout(() => finish(new Error("meow ping timed out")), timeoutMs);
    });
  }

  async ensureMeowed(timeoutMs = 60000) {
    if (this.meowedOnce) return;
    const deadline = Date.now() + timeoutMs;
    while (!this.meowedOnce) {
      if (this.closed) throw this.failedError || new Error("client closed");
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("meow handshake timed out");
      try {
        await this.ping(Math.min(5000, remaining));
      } catch (err) {
        if (Date.now() >= deadline) throw err;
      }
    }
  }

  _ensureTunnelObjects() {
    if (this.wg && this.tcp) return;
    this.wg = new WireguardTunnel({
      privateKey: this.nodeKey.privateKey,
      publicKey: this.nodeKey.publicKey,
      peerPublicKey: this.ci.serverPublic,
      presharedKey: this.ci.presharedKey,
      sendPacket: (pkt) => {
        if (!this.derp) return false;
        return this.derp.sendPacket(this.ci.serverPublic, pkt);
      },
      onPayload: (pkt) => {
        if (this.tcp) this.tcp.handleIP(pkt);
      },
      log: this.log,
    });
    this.tcp = new TCPStack({
      sendPacket: (pkt) => this.wg?.send(pkt) || false,
      localAddr: this.localAddr,
      remoteAddr: this.remoteAddr,
      log: this.log,
    });
  }

  async ensureSession(timeoutMs = 60000) {
    if (this.closed) throw this.failedError || new Error("client closed");
    if (this.wg?.current && this.meowedOnce && this.derp?.connected) return;
    if (this.sessionPromise) return this.sessionPromise;
    this.sessionPromise = (async () => {
      await this.ensureDerp();
      await this.ensureMeowed(timeoutMs);
      this._ensureTunnelObjects();
      await this.wg.ensureKeys(Math.min(15000, timeoutMs));
      if (!this.rekeyTimer) {
        this.rekeyTimer = setInterval(() => this.wg?.maybeRekey(), 20000);
      }
    })().catch((err) => {
      this.sessionPromise = null;
      throw err;
    });
    return this.sessionPromise;
  }

  async dial(port, timeoutMs = 60000) {
    await this.ensureSession(timeoutMs);
    const conn = await this.tcp.dial(port, Math.min(15000, timeoutMs));
    conn.port = port;
    return conn;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.rekeyTimer) clearInterval(this.rekeyTimer);
    this.rekeyTimer = null;
    if (this.wg) this.wg.close();
    if (this.tcp) this.tcp.close();
    if (this.derp) this.derp.close();
    for (const w of this.meowWaiters.splice(0)) w.reject(new Error("client closed"));
  }
}

const dialClients = new Map();

function clientKey(addr, derpMapURL) {
  return `${addr}\u0000${derpMapURL}`;
}


function getDialClient({ addr, derpMapURL, derpMap, verbose, wsFactory }) {
  const key = clientKey(addr, derpMapURL);
  let client = dialClients.get(key);
  if (!client || client.closed) {
    client = new TailcatClient({ addr, derpMapURL, derpMap, verbose, wsFactory });
    dialClients.set(key, client);
  } else if (derpMap && !client.providedDERPMap) {
    client.providedDERPMap = derpMap;
  }
  return client;
}

function dropDialClient(client) {
  for (const [k, v] of dialClients) {
    if (v === client) dialClients.delete(k);
  }
  try { client.close(); } catch {}
}

export async function tailcatPing(opts) {
  const addr = opts?.addr || "";
  const derpMapURL = opts?.derpMapURL || "";
  if (!addr) throw new Error("addr is required");
  if (!derpMapURL) throw new Error("derpMapURL is required");
  const client = new TailcatClient({
    addr,
    derpMapURL,
    derpMap: opts.derpMap,
    verbose: opts.verbose,
    wsFactory: opts.wsFactory,
  });
  try {
    const latencyMs = await client.ping(15000);
    const info = client.info();
    return { latencyMs, regionID: info.regionID, regionHost: info.regionHost };
  } finally {
    client.close();
  }
}

export async function tailcatWarm(opts) {
  const addr = opts?.addr || "";
  const derpMapURL = opts?.derpMapURL || "";
  if (!addr) throw new Error("addr is required");
  if (!derpMapURL) throw new Error("derpMapURL is required");
  const client = getDialClient({
    addr,
    derpMapURL,
    derpMap: opts.derpMap,
    verbose: opts.verbose,
    wsFactory: opts.wsFactory,
  });
  try {
    await client.ensureSession(60000);
  } catch (err) {
    dropDialClient(client);
    throw err;
  }
}

export async function tailcatDial(opts) {
  const addr = opts?.addr || "";
  const derpMapURL = opts?.derpMapURL || "";
  if (!addr) throw new Error("addr is required");
  if (!derpMapURL) throw new Error("derpMapURL is required");
  let port = 1;
  if (opts.port !== undefined && opts.port !== null) {
    const n = Number(opts.port);
    if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error("port must be between 0 and 65535");
    port = n;
  }
  const client = getDialClient({
    addr,
    derpMapURL,
    derpMap: opts.derpMap,
    verbose: opts.verbose,
    wsFactory: opts.wsFactory,
  });
  try {
    return await client.dial(port, 60000);
  } catch (err) {
    dropDialClient(client);
    throw err;
  }
}

export function closeAllClients() {
  for (const client of dialClients.values()) {
    try { client.close(); } catch {}
  }
  dialClients.clear();
}

