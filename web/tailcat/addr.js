// tailcat address ("tc...") parsing and DERP URL helpers.
import { decodeCBOR } from "./cbor.js";

export function decodeBase64URL(text) {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
  const bin = atob(b64 + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function encodeBase64URL(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function toBytes(v, what) {
  if (v instanceof Uint8Array) return v;
  if (Array.isArray(v)) return Uint8Array.from(v);
  throw new Error(`invalid tailcat address: ${what} is not bytes`);
}

function parseRegionWire(wr) {
  if (!wr || typeof wr !== "object") throw new Error("invalid tailcat address: null region");
  const nodes = [];
  for (const wn of wr.N || []) {
    if (!wn || typeof wn !== "object") throw new Error("invalid tailcat address: null node");
    nodes.push({
      Name: wn.n || wn.h || "",
      RegionID: wn.i || wr.i || 0,
      HostName: wn.h || "",
      CertName: wn.t || "",
      IPv4: wn["4"] || "",
      IPv6: wn["6"] || "",
      STUNPort: wn.s || 0,
      DERPPort: wn.d || 0,
      InsecureForTests: !!wn.x,
    });
  }
  return {
    RegionID: wr.i || 0,
    RegionCode: wr.c || "",
    RegionName: wr.m || "",
    Nodes: nodes,
  };
}

export function parseTCAddr(addrText) {
  const raw = String(addrText || "").trim();
  if (!raw.startsWith("tc")) throw new Error('addr must be a tailcat address (starting with "tc")');
  let bytes;
  try {
    bytes = decodeBase64URL(raw.slice(2));
  } catch (err) {
    throw new Error(`base64 decode: ${err?.message || err}`);
  }
  let w;
  try {
    w = decodeCBOR(bytes);
  } catch (err) {
    throw new Error(`CBOR unmarshal: ${err?.message || err}`);
  }
  if (!w || typeof w !== "object") throw new Error("invalid tailcat address");
  const serverPublic = toBytes(w.p, "ServerPublic");
  if (serverPublic.length !== 32) throw new Error("invalid tailcat address: ServerPublic length");
  if (w.y) throw new Error("hybrid (ML-KEM-768) tailcat addresses are not supported yet");
  let psk = new Uint8Array(32);
  if (w.q !== undefined && w.q !== null) {
    const q = toBytes(w.q, "PresharedKey");
    if (q.length !== 32) throw new Error(`invalid tailcat address: WireGuard pre-shared key length ${q.length}, want 32`);
    psk = q;
  }
  let serverDiscoPublic = null;
  if (w.k !== undefined && w.k !== null) {
    const k = toBytes(w.k, "ServerDiscoPublic");
    if (k.length !== 32) throw new Error("invalid tailcat address: ServerDiscoPublic length");
    serverDiscoPublic = k;
  }
  const regions = [];
  for (const wr of w.r || []) regions.push(parseRegionWire(wr));
  regions.forEach((r, i) => {
    if (!r.RegionID) r.RegionID = i + 1;
    if (!r.RegionCode) r.RegionCode = String(r.RegionID);
    for (const n of r.Nodes) {
      if (!n.RegionID) n.RegionID = r.RegionID;
      if (!n.Name) n.Name = n.HostName;
    }
  });
  return {
    raw,
    serverPublic,
    serverDiscoPublic,
    presharedKey: psk,
    hybrid: false,
    regionID: Number(w.i || 0),
    regions,
  };
}

// Compact storage/cache key for a target: base64url(server public key):port.
// Falls back to the raw address when it cannot be parsed.
export function targetKeyFromAddr(addrText, port) {
  const raw = String(addrText || "").trim();
  try {
    const ci = parseTCAddr(raw);
    return `${encodeBase64URL(ci.serverPublic)}:${port}`;
  } catch {
    return `${raw}:${port}`;
  }
}

export function endpointPath(node) {
  for (const p of [node?.Endpoint, node?.Path, node?.URI]) {
    if (typeof p === "string" && p.trim()) {
      const path = p.trim();
      return path.startsWith("/") ? path : "/" + path;
    }
  }
  return null;
}

export function derpNodeURL(node) {
  const host = node.HostName || node.IPv4 || node.IPv6;
  if (!host) throw new Error("DERP node has no hostname");
  const hostPart = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const port = node.DERPPort && Number(node.DERPPort) !== 443 ? `:${node.DERPPort}` : "";
  const path = endpointPath(node) || "/derp";
  const scheme = node.InsecureWS ? "ws" : "wss";
  return `${scheme}://${hostPart}${port}${path}`;
}

export function pickRegion(ci, dm) {
  if (ci.regions.length) return ci.regions[0];
  if (!dm || !dm.Regions) throw new Error("no DERP map regions available");
  let region = null;
  if (ci.regionID === -1) {
    const ids = Object.keys(dm.Regions).map(Number).sort((a, b) => a - b);
    if (ci.regionID === -1) {
      const first = ids[0];
      if (first === undefined) throw new Error("failed to auto-detect any regions");
      region = dm.Regions[String(first)];
    }
  } else {
    region = dm.Regions[String(ci.regionID)];
    if (!region) throw new Error(`tailcat address specified DERP RegionID ${ci.regionID} but no such region exists`);
  }
  const nodes = (region.Nodes || []).filter((n) => n && !n.STUNOnly && (n.HostName || n.IPv4 || n.IPv6));
  if (!nodes.length) throw new Error("DERP region has no usable nodes");
  return { ...region, Nodes: nodes };
}

export function regionHostLabel(ci, region) {
  if (ci.regions.length) {
    const nodes = ci.regions[0].Nodes || [];
    return nodes[0]?.HostName || "";
  }
  return "";
}
