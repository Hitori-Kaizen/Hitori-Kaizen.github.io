// Packet Tracer lab simulator engine (no DOM). Works in the browser and in node (for the self-test).
// Models what these labs need: L2 VLANs (access / trunk / 802.1Q subinterfaces / SVIs), DHCP,
// WPA2-Enterprise/RADIUS, static + RIP + OSPF routing with administrative distance, router and
// multilayer-switch ACLs (in/out, standard/extended), SSH/Telnet to devices (vty transport, access-class,
// login local, RSA keys), ASA security levels, IPsec site-to-site, ASA WebVPN.
// shortcut: no NAT, STP, trunk "allowed vlan" lists, RIP auto-summary or OSPF ABR rules; upgrade if a lab needs it.

const ip2n = s => s.split('.').reduce((a, b) => a * 256 + (+b), 0);
const n2ip = n => [24, 16, 8, 0].map(s => Math.floor(n / 2 ** s) % 256).join('.');
const isIP = s => /^\d{1,3}(\.\d{1,3}){3}$/.test(s || '');
const maskLen = m => ip2n(m).toString(2).replace(/0/g, '').length;
const sameNet = (a, b, m) => isIP(a) && isIP(b) && isIP(m) && (ip2n(a) ^ ip2n(b)) >>> 0 < 2 ** (32 - maskLen(m));
const netOf = (ip, m) => n2ip((ip2n(ip) & ip2n(m)) >>> 0);
const classful = ip => { const a = +ip.split('.')[0]; return netOf(ip, a < 128 ? '255.0.0.0' : a < 192 ? '255.255.0.0' : '255.255.255.0'); };
const wildMatch = (ip, net, wild) => { const w = ip2n(wild); return ((ip2n(ip) | w) >>> 0) === ((ip2n(net) | w) >>> 0); };
const aclMatch = (acl, s, d) => (acl || []).some(([act, sn, sw, dn, dw]) => act === 'permit' && wildMatch(s, sn, sw) && wildMatch(d, dn, dw));
const R = (es, en) => ({ es, en });
const CLIENT = ['pc', 'server', 'laptop', 'iot'];
const routes = d => ['router', 'mls', 'asa'].includes(d.k);           // forwards between networks
const isHost = d => CLIENT.includes(d.k) || d.k === 'ap' || d.k === 'switch';  // one IP + default gateway
const vids = d => d.vlans ? Object.keys(d.vlans) : [...new Set(['1', ...Object.values(d.ifs || {}).map(i => i.vlan).filter(Boolean)])];
const abbr = p => p.replace(/^FastEthernet/, 'Fa').replace(/^GigabitEthernet/, 'Gig').replace(/^Serial/, 'Se');

// ACL check for one packet {proto, icmp, src, dst, sport, dport}. Returns the deny line that hits, or null if permitted.
function portOk(c, p) {
  if (!c) return true;
  if (p == null) return false;
  const [op, a, b] = c;
  return op === 'eq' ? p === a : op === 'neq' ? p !== a : op === 'gt' ? p > a : op === 'lt' ? p < a : op === 'range' ? p >= a && p <= b : false;
}
function aclEval(dev, name, pkt) {
  const acl = name && (dev.acls || {})[name];
  if (!acl) return null; // an ACL that is applied but not created lets everything through (IOS)
  for (const e of acl.lines) {
    if (!wildMatch(pkt.src, e.s[0], e.s[1])) continue;
    if (!acl.std) {
      if (!wildMatch(pkt.dst, e.d[0], e.d[1]) || (e.p !== 'ip' && e.p !== pkt.proto)) continue;
      if (e.icmp && e.icmp !== pkt.icmp) continue;
      if (!portOk(e.sp, pkt.sport) || !portOk(e.dp, pkt.dport)) continue;
    }
    return e.a === 'deny' ? e : null;
  }
  return { a: 'deny', t: 'deny any (implícito / implicit)' };
}

// Which VLAN-tagged L2 domains a cable end carries: { u: untagged key, '<vlan>': tagged key }
function portTags(lab, dn, port) {
  const d = lab.devs[dn];
  if (!d) return { u: dn + '|' + port };
  const c = (d.ifs || {})[port] || {};
  if (c.up === false) return {};
  const v = n => `${dn}|v${n}`;
  if (d.k === 'switch' || d.k === 'mls') {
    if (!d.cfg) return { u: dn + '|*' }; // hub
    if (c.routed) return { u: dn + '|' + port };
    if (c.trunk) { const t = { u: v(c.native || 1) }; for (const n of vids(d)) if (n !== String(c.native || 1)) t[n] = v(n); return t; }
    return { u: v(c.vlan || 1) };
  }
  if (d.k === 'ap' && !/internet/i.test(port)) return { u: dn + '|*' };
  if (d.k === 'asa' && /^Ethernet/.test(port)) return { u: dn + '|Vlan' + (c.vlan || '1') };
  const t = { u: dn + '|' + port };
  for (const [p, i] of Object.entries(d.ifs || {})) if (p.startsWith(port + '.') && i.dot1q && i.up !== false) t[i.nat1q ? 'u' : i.dot1q] = dn + '|' + p;
  return t;
}

const L3if = (d, port, i, key) => ({ dev: d, port, ip: i.ip, mask: i.mask, cmap: i.cmap, sec: i.sec, nameif: i.nameif, key, aclIn: i.aclIn, aclOut: i.aclOut });

function buildLab(raw) {
  const lab = { id: raw.id, raw, devs: {}, ifs: [], notes: raw.notes, links: raw.links, wifi: [], sa: {}, tunnels: new Set(), log: [], nbrs: {} };
  const devs = JSON.parse(JSON.stringify(raw.devs));
  devs.forEach(d => { lab.devs[d.n] = d; d.L3 = []; });
  const wiredPort = {};
  raw.links.forEach(([a, pa, b, pb]) => { wiredPort[a] = wiredPort[a] || pa; wiredPort[b] = wiredPort[b] || pb; });

  // L2: union-find over "device|port" / "device|vlan" keys; a cable joins every VLAN tag both ends carry.
  const parent = {};
  const find = k => (parent[k] = parent[k] && parent[k] !== k ? find(parent[k]) : k);
  const union = (a, b) => { parent[find(a)] = find(b); };
  raw.links.forEach(([a, pa, b, pb]) => { const A = portTags(lab, a, pa), B = portTags(lab, b, pb); for (const t in A) if (B[t]) union(A[t], B[t]); });

  // L3 interfaces
  for (const d of devs) {
    const ifs = Object.entries(d.ifs || {}).filter(([p, i]) => i.ip && isIP(i.ip) && i.up !== false && (d.ifs[p.split('.')[0]] || {}).up !== false);
    if (d.k === 'router' || d.k === 'asa') {
      for (const [port, i] of ifs) d.L3.push(L3if(d, port, i, d.n + '|' + port));
    } else if (d.k === 'mls' || d.k === 'switch') {
      for (const [port, i] of ifs) {
        const svi = /^Vlan(\d+)$/i.exec(port);
        if (svi && vids(d).includes(svi[1])) d.L3.push(L3if(d, port, i, `${d.n}|v${svi[1]}`));
        else if (!svi && d.k === 'mls') d.L3.push(L3if(d, port, i, d.n + '|' + port));
      }
    } else if (d.k === 'ap') {
      if (isIP(d.ip)) d.L3.push({ dev: d, port: 'LAN', ip: d.ip, mask: d.mask, key: portTags(lab, d.n, 'LAN').u });
    } else if (CLIENT.includes(d.k) && (d.ip || d.dhcp)) {
      d.L3.push({ dev: d, port: wiredPort[d.n] || 'Wireless0', ip: d.dhcp ? '' : d.ip, mask: d.dhcp ? '' : d.mask, key: null });
    }
  }
  // WiFi association (WPA2-Enterprise checks the RADIUS server's users and client key)
  const servers = devs.filter(d => d.radius);
  for (const d of devs.filter(x => CLIENT.includes(x.k))) {
    const i = d.L3[0];
    if (!i || wiredPort[d.n]) { if (i) i.key = portTags(lab, d.n, wiredPort[d.n]).u; continue; }
    if (!d.wifi) continue;
    const ap = devs.find(a => a.k === 'ap' && a.wifi && a.wifi.ssid === d.wifi.ssid);
    let why = null;
    if (!ap) why = R(`no hay ningún punto de acceso con SSID "${d.wifi.ssid}"`, `no access point has SSID "${d.wifi.ssid}"`);
    else if (isIP(ap.wifi.radius)) {
      const srv = servers.find(s => s.ip === ap.wifi.radius);
      if (!srv) why = R(`el AP usa RADIUS ${ap.wifi.radius} pero ese servidor AAA no existe`, `the AP points to RADIUS ${ap.wifi.radius} but no AAA server has that IP`);
      else if (srv.radius.clients[ap.ip] !== ap.wifi.secret) why = R(`el servidor AAA no tiene al AP (${ap.ip}) como cliente con la misma clave`, `the AAA server has no client ${ap.ip} with the same secret`);
      else if (srv.radius.users[d.wifi.user] !== d.wifi.pass) why = R(`el usuario "${d.wifi.user}" no existe o la contraseña no coincide en el AAA`, `user "${d.wifi.user}" is missing or the password differs on the AAA server`);
    }
    if (why) { d.wifiErr = why; continue; }
    i.key = ap.n + '|*'; d.ap = ap.n; lab.wifi.push([d.n, ap.n]);
  }
  for (const d of devs) for (const i of d.L3) if (i.key) i.seg = find(i.key);
  lab.ifs = devs.flatMap(d => d.L3);

  // Routing tables: connected (AD 0) + static (AD 1 or floating) + OSPF (110) + RIP (120)
  for (const d of devs.filter(routes)) {
    d.rt = d.L3.map(i => ({ net: netOf(i.ip, i.mask), mask: i.mask, ifc: i, ad: 0, code: 'C' }));
    for (const [net, mask, nh, ad] of d.routes || []) d.rt.push({ net, mask, nh: isIP(nh) ? nh : null, exit: isIP(nh) ? null : nh, ad: +ad || 1, code: 'S' });
  }
  igp(lab, devs, 'ospf');
  igp(lab, devs, 'rip');

  // DHCP: hosts take the next free address from a server / ASA / AP pool on their segment
  const used = new Set(devs.flatMap(d => d.L3.map(i => i.ip)).filter(Boolean));
  const pools = [];
  for (const d of devs) {
    for (const p of d.pools || []) if (d.L3[0] && d.L3[0].seg) pools.push({ seg: d.L3[0].seg, from: p[0], to: p[1], mask: p[2], gw: p[3], by: d.n });
    if (d.k === 'asa') for (const [nameif, o] of Object.entries(d.asa.dhcpd || {})) {
      const i = d.L3.find(x => x.nameif === nameif);
      if (o.on && o.range && i) pools.push({ seg: i.seg, from: o.range[0], to: o.range[1], mask: i.mask, gw: i.ip, by: d.n });
    }
  }
  pools.sort((a, b) => (lab.devs[a.by].k === 'server' ? 0 : 1) - (lab.devs[b.by].k === 'server' ? 0 : 1));
  for (const d of devs) {
    if (!d.dhcp || !d.L3[0] || !d.L3[0].seg) continue;
    const p = pools.find(p => p.seg === d.L3[0].seg);
    if (!p) { d.dhcpErr = true; continue; }
    let n = ip2n(p.from);
    while (used.has(n2ip(n)) && n < ip2n(p.to)) n++;
    const i = d.L3[0]; i.ip = n2ip(n); i.mask = p.mask; d.gw = p.gw; d.dhcpBy = p.by; used.add(i.ip);
  }
  return lab;
}

// ---- dynamic routing (RIP hop count / OSPF cost, Dijkstra from every router) ----
function ridOf(d) {
  if (d.ospf && d.ospf.rid) return d.ospf.rid;
  const lo = d.L3.filter(i => /^Loopback/i.test(i.port));
  return n2ip(Math.max(...(lo.length ? lo : d.L3).map(i => ip2n(i.ip)), 0));
}
const ifCfg = i => (i.dev.ifs || {})[i.port] || {};
const isP2P = i => /^Serial/i.test(i.port) || !!ifCfg(i).p2p;
function ocost(i) {
  const c = ifCfg(i);
  if (c.ocost) return c.ocost;
  const bw = c.bw || (/^Serial/i.test(i.port) ? 1544 : /^(Fast|Ethernet)/i.test(i.port) ? 100000 : 1000000);
  return Math.max(1, Math.floor(((i.dev.ospf || {}).ref || 100) * 1000 / bw));
}
const helloDead = i => { const c = ifCfg(i); return `${c.hello || 10}/${c.dead || (c.hello ? c.hello * 4 : 40)}`; };

function igp(lab, devs, proto) {
  const rs = devs.filter(d => routes(d) && d[proto]);
  if (!rs.length) return;
  const en = new Map();
  for (const d of rs) for (const i of d.L3) {
    const P = d[proto];
    let area = null;
    if (proto === 'ospf') { const c = ifCfg(i); if (c.oarea != null) area = c.oarea; else { const n = P.nets.find(([n, w]) => wildMatch(i.ip, n, w)); if (n) area = n[2]; } }
    else if (P.nets.some(n => isIP(n) && classful(n) === classful(i.ip))) area = '0';
    if (area == null) continue;
    area = isIP(area) ? String(ip2n(area)) : String(area);
    en.set(i, { area, passive: P.passive.includes(i.port) });
    (i.igp = i.igp || {})[proto] = en.get(i);
  }
  const edges = new Map(rs.map(d => [d, []]));
  const nb = lab.nbrs[proto] = {};
  for (const a of en.keys()) for (const b of en.keys()) {
    if (a.dev === b.dev || !a.seg || a.seg !== b.seg || a.mask !== b.mask || !sameNet(a.ip, b.ip, a.mask)) continue;
    const ea = en.get(a), eb = en.get(b);
    if (proto === 'ospf') {
      if (ea.passive || eb.passive || ea.area !== eb.area || helloDead(a) !== helloDead(b) || ridOf(a.dev) === ridOf(b.dev)) continue;
      if (aclEval(a.dev, a.aclIn, { proto: 'ospf', src: b.ip, dst: '224.0.0.5' }) || aclEval(b.dev, b.aclIn, { proto: 'ospf', src: a.ip, dst: '224.0.0.5' })) continue;
    } else { // a learns from b: b must send (not passive), versions must match, a's inbound ACL must let UDP 520 in
      const va = a.dev.rip.ver, vb = b.dev.rip.ver;
      if (eb.passive || (va === 2 && vb !== 2) || (va === 1 && vb === 2)) continue;
      if (aclEval(a.dev, a.aclIn, { proto: 'udp', sport: 520, dport: 520, src: b.ip, dst: '224.0.0.9' })) continue;
    }
    edges.get(a.dev).push({ to: b.dev, out: a, nb: b, cost: proto === 'ospf' ? ocost(a) : 1 });
    (nb[a.dev.n] = nb[a.dev.n] || []).push({ a, b });
  }
  if (proto === 'ospf') lab.ospfIfs = [...en.keys()].filter(i => !en.get(i).passive);
  for (const X of rs) {
    const dist = new Map([[X, 0]]), first = new Map(), done = new Set();
    for (;;) {
      let u = null;
      for (const [k, v] of dist) if (!done.has(k) && (u === null || v < dist.get(u))) u = k;
      if (u === null) break;
      done.add(u);
      for (const e of edges.get(u)) {
        const nd = dist.get(u) + e.cost;
        if (!dist.has(e.to) || nd < dist.get(e.to)) { dist.set(e.to, nd); first.set(e.to, u === X ? e : first.get(u)); }
      }
    }
    const best = {};
    for (const [Y, dY] of dist) {
      if (Y === X) continue;
      const P = Y[proto], adv = [];
      for (const j of Y.L3) if (en.has(j)) adv.push({ net: netOf(j.ip, j.mask), mask: j.mask, m: dY + (proto === 'ospf' ? ocost(j) : 0), area: en.get(j).area, code: proto === 'ospf' ? 'O' : 'R' });
      if (P.def && (P.def === 'always' || Y.rt.some(r => r.code === 'S' && r.mask === '0.0.0.0'))) adv.push({ net: '0.0.0.0', mask: '0.0.0.0', m: proto === 'ospf' ? 1 : dY, code: proto === 'ospf' ? 'O*E2' : 'R*' });
      if (P.redist) for (const r of Y.rt) if (r.code === 'S' && r.mask !== '0.0.0.0') adv.push({ net: r.net, mask: r.mask, m: proto === 'ospf' ? 20 : dY, code: proto === 'ospf' ? 'O E2' : 'R' });
      for (const a of adv) {
        const k = a.net + '/' + a.mask;
        if ((proto === 'rip' && a.m > 15) || (best[k] && best[k].m <= a.m)) continue;
        best[k] = { ...a, fh: first.get(Y) };
      }
    }
    const mine = new Set(X.L3.filter(i => en.has(i)).map(i => en.get(i).area));
    for (const a of Object.values(best)) {
      if (X.L3.some(i => netOf(i.ip, i.mask) === a.net && i.mask === a.mask)) continue;
      X.rt.push({ net: a.net, mask: a.mask, ifc: a.fh.out, nh: a.fh.nb.ip, ad: proto === 'ospf' ? 110 : 120, code: a.code === 'O' && !mine.has(a.area) ? 'O IA' : a.code, metric: a.m });
    }
  }
}

// Longest prefix first, then lowest administrative distance; static routes must resolve their next hop.
function lookup(lab, d, dst, depth = 0, skip = null) {
  const c = (d.rt || []).filter(r => r !== skip && sameNet(dst, r.net, r.mask)).sort((a, b) => maskLen(b.mask) - maskLen(a.mask) || a.ad - b.ad);
  for (const r of c) { const x = resolve(lab, d, r, dst, depth); if (x) return { ...x, r }; }
  return null;
}
function resolve(lab, d, r, dst, depth) {
  if (r.code === 'C') return { ifc: r.ifc, nh: dst };
  if (r.ifc) return { ifc: r.ifc, nh: r.nh };
  if (r.exit) {
    const i = d.L3.find(x => x.port === r.exit);
    if (!i) return null;
    const o = lab.ifs.filter(x => x !== i && x.seg && x.seg === i.seg);
    return { ifc: i, nh: o.length === 1 ? o[0].ip : dst };
  }
  if (depth > 3) return null;
  const v = lookup(lab, d, r.nh, depth + 1, r);
  return v && { ifc: v.ifc, nh: v.r.code === 'C' ? r.nh : v.nh };
}

const owner = (lab, ip) => lab.ifs.find(i => i.ip === ip);

function noRouteWhy(lab, d, dst) {
  let es = '', en = '';
  const own = lab.ifs.find(i => routes(i.dev) && sameNet(dst, i.ip, i.mask));
  if (!own) { es = ' (ningún router tiene una interfaz en esa red: ¿falta la IP en la interfaz o en la SVI?)'; en = ' (no router has an interface in that network: missing IP on the interface or SVI?)'; }
  else for (const p of ['ospf', 'rip']) {
    if (!d[p] || own.dev === d) continue;
    const P = p.toUpperCase();
    if (!(lab.nbrs[p] || {})[d.n]) { es = ` (${d.n} no tiene vecinos ${P}: revisa los network, las áreas y los hello/dead)`; en = ` (${d.n} has no ${P} neighbors: check network statements, areas and hello/dead)`; }
    else if (!own.dev[p]) { es = ` (${own.dev.n} tiene esa red pero no usa ${P})`; en = ` (${own.dev.n} has that network but does not run ${P})`; }
    else if (!(own.igp || {})[p]) { es = ` (${own.dev.n} no anuncia ${netOf(own.ip, own.mask)} en ${P}: falta su "network")`; en = ` (${own.dev.n} does not advertise ${netOf(own.ip, own.mask)} in ${P}: missing "network")`; }
    break;
  }
  return R(`${d.n} no tiene ruta hacia ${dst}${es}`, `${d.n} has no route to ${dst}${en}`);
}

function route(lab, d, dst) {
  if (isHost(d)) {
    const i = d.L3[0];
    if (!i || !i.ip) return { err: R(`${d.n} no tiene IP`, `${d.n} has no IP address`) };
    if (sameNet(dst, i.ip, i.mask)) return { ifc: i, nh: dst };
    if (!d.gw) return { err: R(`${d.n} no tiene puerta de enlace`, `${d.n} has no default gateway`) };
    if (d.gw === i.ip) return { err: R(`la puerta de enlace de ${d.n} es su propia IP (${d.gw}): tiene que ser la del router`, `${d.n}'s default gateway is its own IP (${d.gw}): it must be the router's`) };
    if (!sameNet(d.gw, i.ip, i.mask)) return { err: R(`la puerta de enlace ${d.gw} de ${d.n} no está en su red (${i.ip}/${maskLen(i.mask)})`, `${d.n}'s gateway ${d.gw} is not in its own network (${i.ip}/${maskLen(i.mask)})`) };
    return { ifc: i, nh: d.gw };
  }
  return lookup(lab, d, dst) || { err: noRouteWhy(lab, d, dst), unreach: true };
}

function tunnel(lab, A, aIfc, e, src, dst) {
  const fail = (es, en) => ({ err: R(`VPN ${A.n}: ${es}`, `VPN ${A.n}: ${en}`) });
  const b = owner(lab, e.peer);
  if (!b) return fail(`el peer ${e.peer} no existe en la red (¿IP mal escrita?)`, `peer ${e.peer} does not exist (typo?)`);
  const B = b.dev;
  if (B === A) return fail(`"set peer ${e.peer}" apunta a su propia IP; debe ser la IP del otro router`, `"set peer ${e.peer}" is its own IP; it must be the other router's IP`);
  if (!A.ts || !A.ts[e.ts]) return fail(`el transform-set "${e.ts}" no está creado`, `transform-set "${e.ts}" is not defined`);
  const kA = (A.keys || {})[e.peer];
  if (!kA) return fail(`falta "crypto isakmp key ... address ${e.peer}"`, `missing "crypto isakmp key ... address ${e.peer}"`);
  if (!b.cmap) return fail(`${B.n} no tiene el crypto map aplicado en ${b.port} (falta "crypto map ..." en la interfaz)`, `${B.n} has no crypto map applied on ${b.port}`);
  const eB = ((B.maps || {})[b.cmap] || []).find(x => x.peer === aIfc.ip);
  if (!eB) return fail(`el crypto map de ${B.n} no tiene "set peer ${aIfc.ip}" (tiene: ${((B.maps || {})[b.cmap] || []).map(x => x.peer).join(', ') || 'nada'})`, `${B.n}'s crypto map has no "set peer ${aIfc.ip}"`);
  const kB = (B.keys || {})[aIfc.ip];
  if (!kB) return fail(`${B.n} no tiene "crypto isakmp key ... address ${aIfc.ip}"`, `${B.n} is missing "crypto isakmp key ... address ${aIfc.ip}"`);
  if (kA !== kB) return fail(`las claves pre-compartidas no coinciden (${kA} ≠ ${kB})`, `pre-shared keys differ (${kA} ≠ ${kB})`);
  const fmt = p => `${p.encr}/${p.hash}/${p.auth}/group ${p.group}`;
  const pa = Object.values(A.pol || {}), pb = Object.values(B.pol || {});
  const ok1 = pa.some(x => x.auth === 'pre-share' && pb.some(y => fmt(x) === fmt(y)));
  if (!ok1) return fail(`fase 1 (ISAKMP) falla: ninguna policy coincide. ${A.n}: [${pa.map(fmt).join(' | ') || 'ninguna'}] vs ${B.n}: [${pb.map(fmt).join(' | ') || 'ninguna'}]`,
    `phase 1 (ISAKMP) fails: no matching policy. ${A.n}: [${pa.map(fmt).join(' | ') || 'none'}] vs ${B.n}: [${pb.map(fmt).join(' | ') || 'none'}]`);
  const tB = (B.ts || {})[eB.ts];
  if (!tB || tB.trim() !== A.ts[e.ts].trim()) return fail(`fase 2 falla: los transform-set no coinciden (${A.ts[e.ts]} vs ${tB || 'no existe'})`, `phase 2 fails: transform-sets differ`);
  if (!aclMatch((B.acl || {})[eB.acl], dst, src)) return fail(`la ACL ${eB.acl} de ${B.n} no es el espejo (tiene que ser origen ↔ destino al revés)`, `${B.n}'s ACL ${eB.acl} is not the mirror image`);
  return { ok: true, A, B, id: [A.n, B.n].sort().join(' <-> ') };
}

const aclWhy = (dev, ifc, dir, name, h) => R(`la ACL ${name} (${dir}) de ${dev.n} en ${ifc.port} lo bloquea: "${h.t}"`, `ACL ${name} (${dir}) on ${dev.n} ${ifc.port} blocks it: "${h.t}"`);

// Walk one packet hop by hop. Returns {ok, hops:[[fromDev,toDev,enc]], err, unreach}
function forward(lab, srcDev, src, dst, pkt = { proto: 'icmp', icmp: 'echo' }) {
  pkt = { ...pkt, src, dst };
  let cur = srcDev, inIfc = null, enc = false;
  const hops = [], newTunnels = [];
  for (let ttl = 0; ttl < 30; ttl++) {
    if (inIfc && inIfc.aclIn && routes(cur)) {
      const h = aclEval(cur, inIfc.aclIn, pkt);
      if (h) return { hops, err: aclWhy(cur, inIfc, 'in', inIfc.aclIn, h), at: cur };
    }
    const mine = cur.L3.find(i => i.ip === dst);
    if (mine) {
      if (cur.k === 'asa' && inIfc && inIfc !== mine)
        return { hops, err: R(`el ASA solo responde al ping en la interfaz por la que llegas (${inIfc.ip})`, `the ASA only answers pings on the interface you arrive on (${inIfc.ip})`) };
      return { ok: true, hops, newTunnels };
    }
    if (cur !== srcDev && isHost(cur)) return { hops, err: R(`${cur.n} no reenvía paquetes`, `${cur.n} does not forward packets`) };
    const r = route(lab, cur, dst);
    if (r.err) return { hops, err: r.err, unreach: r.unreach && cur !== srcDev, at: cur };
    if (cur.k === 'asa' && inIfc && !(inIfc.sec > r.ifc.sec))
      return { hops, err: R(`el ASA bloquea el tráfico de ${inIfc.nameif} (security ${inIfc.sec}) a ${r.ifc.nameif} (security ${r.ifc.sec}). Sin ACL solo deja pasar de más seguridad a menos, y no deja volver la respuesta del ping`,
        `the ASA blocks traffic from ${inIfc.nameif} (security ${inIfc.sec}) to ${r.ifc.nameif} (security ${r.ifc.sec}). Without an ACL it only allows higher to lower, and ping replies can't come back`) };
    if (cur !== srcDev && r.ifc.aclOut && routes(cur)) { // traffic the router creates itself skips outbound ACLs
      const h = aclEval(cur, r.ifc.aclOut, pkt);
      if (h) return { hops, err: aclWhy(cur, r.ifc, 'out', r.ifc.aclOut, h), at: cur };
    }
    enc = false;
    if (cur.k === 'router' && r.ifc.cmap) {
      for (const e of [...(cur.maps[r.ifc.cmap] || [])].sort((a, b) => a.seq - b.seq)) {
        if (!aclMatch((cur.acl || {})[e.acl], src, dst)) continue;
        const t = tunnel(lab, cur, r.ifc, e, src, dst);
        if (t.err) return { hops, err: t.err, at: cur };
        enc = true;
        if (!lab.tunnels.has(t.id)) { lab.tunnels.add(t.id); newTunnels.push(t.id); }
        const s = (lab.sa[cur.n] = lab.sa[cur.n] || {}), p = (s[e.peer] = s[e.peer] || { enc: 0, dec: 0, local: r.ifc.ip, acl: e.acl });
        p.enc++;
        const bs = (lab.sa[t.B.n] = lab.sa[t.B.n] || {}), bp = (bs[r.ifc.ip] = bs[r.ifc.ip] || { enc: 0, dec: 0, local: e.peer });
        bp.dec++;
        break;
      }
    }
    const nb = lab.ifs.find(i => i !== r.ifc && i.ip === r.nh && i.seg && i.seg === r.ifc.seg);
    if (!nb) return { hops, err: R(`${cur.n} no encuentra a ${r.nh} en su red (nadie responde al ARP: cable, IP, VLAN o equipo apagado)`, `${cur.n} can't find ${r.nh} on its segment (no ARP reply: cable, IP, VLAN or device)`), at: cur };
    if (nb.dev.k === 'router' && nb.cmap && !enc) {
      const hit = (nb.dev.maps[nb.cmap] || []).find(e => aclMatch((nb.dev.acl || {})[e.acl], dst, src));
      if (hit) return { hops: [...hops, [cur, nb.dev, false]], err: R(`${nb.dev.n} descarta el paquete: llega sin cifrar pero su ACL ${hit.acl} dice que ese tráfico debe ir por la VPN (la ACL del otro lado no está invertida o no tiene crypto map)`,
        `${nb.dev.n} drops it: it arrives unencrypted but its ACL ${hit.acl} says that traffic must use the VPN`), at: nb.dev };
    }
    hops.push([cur, nb.dev, enc]);
    cur = nb.dev; inIfc = nb;
  }
  return { hops, err: R('bucle de enrutamiento (TTL agotado)', 'routing loop (TTL expired)') };
}

function srcIpFor(lab, d, dst) {
  if (isHost(d)) return d.L3[0] && d.L3[0].ip;
  const r = route(lab, d, dst);
  return r.ifc ? r.ifc.ip : (d.L3[0] || {}).ip;
}

// One request + reply (ICMP echo by default, or {req, rep} packet shapes for TCP/UDP).
// Returns {ok, why, req, rep, routers, unreachFrom, to}
function echo(lab, d, dst, pk) {
  const src = srcIpFor(lab, d, dst);
  if (!src) return { ok: false, why: R(`${d.n} no tiene IP${d.dhcpErr ? ' (no hay servidor DHCP en su red)' : d.wifiErr ? ' (no se conecta al WiFi)' : ''}`, `${d.n} has no IP`), req: { hops: [] } };
  if (!isIP(dst)) return { ok: false, why: R('IP no válida', 'invalid IP'), req: { hops: [] } };
  const req = forward(lab, d, src, dst, pk && pk.req);
  if (!req.ok) return { ok: false, why: req.err, req, unreachFrom: req.unreach ? req.at : null };
  const back = req.hops.length ? req.hops[req.hops.length - 1][1] : d;
  const rep = forward(lab, back, dst, src, pk ? pk.rep : { proto: 'icmp', icmp: 'echo-reply' });
  const fresh = [...req.newTunnels, ...(rep.newTunnels || [])];
  if (!rep.ok) return { ok: false, why: R(`la ida llega, pero la respuesta no vuelve: ${rep.err.es}`, `the request arrives but the reply can't come back: ${rep.err.en}`), req, rep, to: back };
  const routers = rep.hops.filter(h => !isHost(h[1]) || h[1] === d).length - 1;
  return { ok: true, req, rep, routers, ikeWait: fresh.length > 0, fresh, to: back, src };
}

function pingText(lab, d, dst, lang) {
  const out = [], tries = [];
  const router = !CLIENT.includes(d.k);
  out.push(router ? `Type escape sequence to abort.\nSending 5, 100-byte ICMP Echos to ${dst}, timeout is 2 seconds:` : `\nPinging ${dst} with 32 bytes of data:\n`);
  let marks = '', okN = 0, last;
  for (let k = 0; k < (router ? 5 : 4); k++) {
    const r = echo(lab, d, dst); last = r; tries.push(r);
    const ok = r.ok && !r.ikeWait;
    if (ok) okN++;
    if (router) marks += ok ? '!' : (r.unreachFrom ? 'U' : '.');
    else if (ok) out.push(`Reply from ${dst}: bytes=32 time<1ms TTL=${(CLIENT.includes(r.to.k) ? 128 : 255) - Math.max(0, r.routers)}`);
    else if (r.unreachFrom) out.push(`Reply from ${srcIpFor(lab, r.unreachFrom, srcIpFor(lab, d, dst))}: Destination host unreachable.`);
    else out.push('Request timed out.');
  }
  if (router) out.push(marks, `Success rate is ${Math.round(okN / 5 * 100)} percent (${okN}/5)`);
  else out.push(`\nPing statistics for ${dst}:\n    Packets: Sent = 4, Received = ${okN}, Lost = ${4 - okN} (${Math.round((4 - okN) / 4 * 100)}% loss),`);
  const ike = tries.find(t => t.ikeWait);
  let why = null;
  if (okN === 0 && last && last.why) why = last.why[lang];
  else if (ike) why = lang === 'es' ? `El primer paquete se pierde mientras se levanta la VPN (${ike.fresh.join(', ')}). Normal en Packet Tracer.` : `The first packet is lost while the VPN comes up (${ike.fresh.join(', ')}). Normal in Packet Tracer.`;
  return { text: out.join('\n'), ok: okN > 0, why, path: last, enc: (last && last.req.hops.some(h => h[2])) };
}

function tracertText(lab, d, dst) {
  const src = srcIpFor(lab, d, dst);
  const req = src ? forward(lab, d, src, dst) : { hops: [] };
  const out = [`\nTracing route to ${dst} over a maximum of 30 hops:\n`];
  let n = 0;
  for (const [from, to] of req.hops) {
    const via = lab.ifs.find(i => i.dev === to && i.seg && from.L3.some(f => f.seg === i.seg)) || to.L3[0];
    out.push(`  ${++n}   0 ms   0 ms   0 ms   ${to.L3.some(i => i.ip === dst) ? dst : via ? via.ip : '?'}`);
  }
  if (!req.ok) for (let k = 0; k < 2; k++) out.push(`  ${++n}   *      *      *      Request timed out.`);
  out.push('\nTrace complete.');
  return out.join('\n');
}

// ---- TCP/UDP services, SSH / Telnet ----
const SVC = { http: ['tcp', 80], https: ['tcp', 443], ftp: ['tcp', 21], tftp: ['udp', 69], telnet: ['tcp', 23], ssh: ['tcp', 22], smtp: ['tcp', 25], dns: ['udp', 53], snmp: ['udp', 161], pop3: ['tcp', 110] };
const service = (lab, d, svc, dst) => { const [proto, port] = SVC[svc]; return echo(lab, d, dst, { req: { proto, sport: 1025, dport: port }, rep: { proto, sport: port, dport: 1025 } }); };

function testText(lab, d, svc, dst, lang) {
  if (!SVC[svc]) return { text: `test <${Object.keys(SVC).join('|')}> <ip>`, ok: false };
  const [proto, port] = SVC[svc], r = service(lab, d, svc, dst), head = `${svc.toUpperCase()} (${proto}/${port}) ${r.src || srcIpFor(lab, d, dst)} -> ${dst}:`;
  if (!r.ok) return { text: `${head} ✗ bloqueado / blocked`, ok: false, why: r.why[lang], path: r };
  const noSrv = !['server', 'router', 'mls', 'switch'].includes(r.to.k) || (r.to.k !== 'server' && !['ssh', 'telnet'].includes(svc));
  const es = `Ninguna ACL bloquea ${svc.toUpperCase()} por este camino.` + (noSrv ? ` (${r.to.n} no tiene ese servidor, así que en Packet Tracer no contestaría: aquí solo se comprueban rutas y ACL.)` : '');
  const en = `No ACL blocks ${svc.toUpperCase()} on this path.` + (noSrv ? ` (${r.to.n} runs no such server, so it would not answer in Packet Tracer: this only checks routes and ACLs.)` : '');
  return { text: `${head} ✓ llega / reaches ${r.to.n}`, ok: true, why: lang === 'es' ? es : en, path: r };
}

// proto 'ssh' | 'telnet'. Returns {ok, dev, priv, out, why}
function remoteLogin(lab, d, proto, user, dst) {
  const refused = '% Connection refused by remote host';
  const r = service(lab, d, proto, dst);
  if (!r.ok) return { out: '% Connection timed out; remote host not responding', why: r.why };
  const t = r.to, v = t.vty || {}, tr = v.transport || ['all'];
  if (user == null) user = Object.keys(t.logins || {})[0] || ''; // telnet: answer "Username:" with the first local user
  if (!['router', 'mls', 'switch'].includes(t.k) || !t.cfg) return { out: refused, why: R(`${t.n} no tiene servidor ${proto.toUpperCase()} (es un equipo final)`, `${t.n} runs no ${proto.toUpperCase()} server (it is an end device)`) };
  if (!tr.includes('all') && !tr.includes(proto)) return { out: refused, why: R(`la vty de ${t.n} solo acepta "transport input ${tr.join(' ')}"`, `${t.n}'s vty only allows "transport input ${tr.join(' ')}"`) };
  if (proto === 'ssh' && !t.rsa) return { out: refused, why: R(`${t.n} no tiene claves RSA: falta "crypto key generate rsa" (antes, hostname e ip domain-name)`, `${t.n} has no RSA keys: missing "crypto key generate rsa" (needs hostname and ip domain-name first)`) };
  if (v.ac) { const h = aclEval(t, v.ac, { proto: 'tcp', src: r.src, dst }); if (h) return { out: refused, why: R(`"access-class ${v.ac} in" en la vty de ${t.n} no deja entrar a ${r.src} ("${h.t}")`, `"access-class ${v.ac} in" on ${t.n}'s vty does not let ${r.src} in ("${h.t}")`) }; }
  if (proto === 'ssh' && v.login !== 'local') return { out: '% Login invalid', why: R(`para SSH la vty de ${t.n} necesita "login local" y un username`, `SSH needs "login local" and a username on ${t.n}'s vty`) };
  if (v.login === 'local' && !(user in (t.logins || {}))) return { out: '% Login invalid', why: R(`el usuario "${user}" no existe en ${t.n} (username ${user} secret ...)`, `user "${user}" does not exist on ${t.n}`) };
  if (v.login === 'line' && !v.pass) return { out: 'Password required, but none set', why: R(`la vty de ${t.n} tiene "login" pero no tiene password`, `${t.n}'s vty has "login" but no password`) };
  return { ok: true, dev: t, priv: v.login === 'local' ? t.logins[user] : 1, out: v.login ? 'Password: ' : '' };
}

function showText(lab, d, cmd) {
  const c = cmd.trim().toLowerCase().split(/\s+/);
  const is = (...words) => words.length === c.length && words.every((w, k) => w.startsWith(c[k]));
  if (is('show', 'running-config') || is('show', 'run')) return (d.cfg || ['(no running-config)']).join('\n');
  if (is('show', 'ip', 'route')) {
    if (!d.rt) return `Default gateway is ${d.gw || 'not set'}`;
    const best = {};
    for (const r of d.rt) {
      const k = r.net + '/' + r.mask;
      if ((best[k] && best[k].ad <= r.ad) || (r.code === 'S' && !resolve(lab, d, r, r.net, 0))) continue;
      best[k] = r;
    }
    const dft = best['0.0.0.0/0.0.0.0'];
    const L = ['Codes: L - local, C - connected, S - static, R - RIP, O - OSPF, IA - OSPF inter area', '       E2 - OSPF external type 2, * - candidate default', '',
      dft ? `Gateway of last resort is ${dft.nh || dft.exit} to network 0.0.0.0` : 'Gateway of last resort is not set', ''];
    for (const r of Object.values(best).sort((a, b) => ip2n(a.net) - ip2n(b.net) || maskLen(a.mask) - maskLen(b.mask))) {
      const p = `${r.net}/${maskLen(r.mask)}`;
      if (r.code === 'C') { L.push(`C    ${p} is directly connected, ${r.ifc.port}`, `L    ${r.ifc.ip}/32 is directly connected, ${r.ifc.port}`); continue; }
      const code = (r.code === 'S' && r.mask === '0.0.0.0' ? 'S*' : r.code).padEnd(5);
      L.push(r.exit ? `${code}${p} is directly connected, ${r.exit}` : `${code}${p} [${r.ad}/${r.metric || 0}] via ${r.nh}${r.ifc ? `, 00:00:12, ${r.ifc.port}` : ''}`);
    }
    return L.join('\n');
  }
  if (is('show', 'ip', 'interface', 'brief') || is('show', 'interface', 'ip', 'brief'))
    return ['Interface              IP-Address      Status'].concat(Object.entries(d.ifs || {}).map(([p, i]) => `${p.padEnd(22)} ${(i.ip || 'unassigned').padEnd(15)} ${i.up === false ? 'administratively down' : 'up'}`)).join('\n');
  if (is('show', 'ip', 'ospf', 'neighbor')) {
    if (!d.ospf) return '% OSPF: No router process is configured';
    const dr = seg => (lab.ospfIfs || []).filter(x => x.seg === seg && !isP2P(x) && (ifCfg(x).opri ?? 1) > 0)
      .sort((a, b) => (ifCfg(b).opri ?? 1) - (ifCfg(a).opri ?? 1) || ip2n(ridOf(b.dev)) - ip2n(ridOf(a.dev)));
    const rows = ((lab.nbrs.ospf || {})[d.n] || []).map(({ a, b }) => {
      const e = dr(a.seg), p2p = isP2P(a) || isP2P(b);
      const st = p2p ? 'FULL/  -' : b === e[0] ? 'FULL/DR' : b === e[1] ? 'FULL/BDR' : (a === e[0] || a === e[1]) ? 'FULL/DROTHER' : '2WAY/DROTHER';
      return `${ridOf(b.dev).padEnd(15)} ${String(p2p ? 0 : ifCfg(b).opri ?? 1).padStart(3)}   ${st.padEnd(15)} 00:00:35    ${b.ip.padEnd(15)} ${a.port}`;
    });
    return 'Neighbor ID     Pri   State           Dead Time   Address         Interface\n' + (rows.join('\n') || '(sin vecinos / no neighbors)');
  }
  if (is('show', 'ip', 'protocols')) {
    const L = [];
    if (d.ospf) L.push(`Routing Protocol is "ospf ${d.ospf.pid}"`, `  Router ID ${ridOf(d)}`, '  Routing for Networks:', ...d.ospf.nets.map(([n, w, a]) => `    ${n} ${w} area ${a}`),
      ...(d.ospf.passive.length ? ['  Passive Interface(s):', ...d.ospf.passive.map(p => '    ' + p)] : []), '  Distance: (default is 110)', '');
    if (d.rip) L.push('Routing Protocol is "rip"', `  Default version control: send version ${d.rip.ver || 1}, receive ${d.rip.ver ? 'version ' + d.rip.ver : 'any version'}`,
      `  Automatic network summarization is ${d.rip.noauto ? 'not ' : ''}in effect`, '  Routing for Networks:', ...d.rip.nets.map(n => '    ' + n), '  Distance: (default is 120)');
    return L.join('\n') || '(no routing protocol is configured)';
  }
  if ((is('show', 'vlan', 'brief') || is('show', 'vlan')) && ['switch', 'mls'].includes(d.k)) {
    const ports = {}, all = new Set(Object.keys(d.ifs || {}).filter(p => !/^(Vlan|Loopback|Port-channel)/i.test(p) && !p.includes('.')));
    lab.links.forEach(([a, pa, b, pb]) => { if (a === d.n) all.add(pa); if (b === d.n) all.add(pb); });
    for (const p of [...all].sort((x, y) => x.localeCompare(y, 'en', { numeric: true }))) { const i = (d.ifs || {})[p] || {}; if (!i.trunk && !i.routed) (ports[i.vlan || '1'] = ports[i.vlan || '1'] || []).push(abbr(p)); }
    return 'VLAN Name                             Status    Ports\n---- -------------------------------- --------- -------------------------------\n' +
      vids(d).sort((a, b) => a - b).map(v => `${v.padEnd(4)} ${((d.vlans || {})[v] || (v === '1' ? 'default' : 'VLAN' + v.padStart(4, '0'))).padEnd(32)} active    ${(ports[v] || []).join(', ')}`).join('\n');
  }
  if (is('show', 'interfaces', 'trunk')) {
    const t = Object.entries(d.ifs || {}).filter(([, i]) => i.trunk);
    if (!t.length) return '(no hay puertos trunk / no trunk ports)';
    return 'Port        Mode         Encapsulation  Status        Native vlan\n' + t.map(([p, i]) => `${abbr(p).padEnd(11)} on           802.1q         trunking      ${i.native || 1}`).join('\n') +
      '\n\nPort        Vlans allowed and active in management domain\n' + t.map(([p]) => `${abbr(p).padEnd(11)} ${vids(d).join(',')}`).join('\n');
  }
  if (is('show', 'crypto', 'isakmp', 'sa')) {
    const rows = [...lab.tunnels].filter(t => t.split(' <-> ').includes(d.n));
    return 'dst             src             state          conn-id status\n' + (rows.length ? Object.entries(lab.sa[d.n] || {}).map(([peer, p]) => `${peer.padEnd(15)} ${p.local.padEnd(15)} QM_IDLE        1001    ACTIVE`).join('\n') : '(no SA yet — send a ping that matches the crypto ACL)');
  }
  if (is('show', 'crypto', 'ipsec', 'sa')) {
    const s = lab.sa[d.n];
    if (!s) return `interface: ${(d.L3.find(i => i.cmap) || {}).port || '-'}\n    (no IPsec SA yet — ping between the two LANs first)`;
    return Object.entries(s).map(([peer, p]) => `   local crypto endpt.: ${p.local}, remote crypto endpt.:${peer}\n    #pkts encaps: ${p.enc}, #pkts encrypt: ${p.enc}, #pkts digest: ${p.enc}\n    #pkts decaps: ${p.dec}, #pkts decrypt: ${p.dec}, #pkts verify: ${p.dec}`).join('\n\n');
  }
  if (is('show', 'access-lists')) {
    const a = Object.entries(d.acls || {});
    if (a.length) return a.map(([n, l]) => `${l.std ? 'Standard' : 'Extended'} IP access list ${n}\n` + l.lines.map((e, k) => `    ${(k + 1) * 10} ${e.t}`).join('\n')).join('\n');
    return Object.entries(d.acl || {}).map(([n, l]) => `Extended IP access list ${n}\n` + l.map((e, k) => `    ${(k + 1) * 10} ${e[0]} ip ${e[1]} ${e[2]} ${e[3]} ${e[4]}`).join('\n')).join('\n') || '(no access lists)';
  }
  return null;
}

// Minimal browser: HTTP to servers, ASA WebVPN portal with users and bookmarks.
function browse(lab, d, url) {
  const host = url.replace(/^\w+:\/\//, '').split('/')[0];
  const target = isIP(host) ? owner(lab, host) : lab.ifs.find(i => i.dev.n.toLowerCase().replace(/\.+/g, '.') === host.toLowerCase());
  if (!target) return { err: R(`No se encuentra ${host} (no hay DNS en este lab: usa la IP)`, `Can't find ${host} (no DNS in this lab: use the IP)`) };
  const r = echo(lab, d, target.ip);
  if (!r.ok) return { err: R(`Request Timeout: ${r.why.es}`, `Request Timeout: ${r.why.en}`) };
  const t = target.dev;
  if (t.k === 'asa') {
    if (!(t.asa.webvpn || []).includes(target.nameif)) return { err: R(`El ASA no tiene WebVPN activado en "${target.nameif}" (webvpn / enable ${target.nameif})`, `WebVPN is not enabled on "${target.nameif}"`) };
    return { portal: t, ip: target.ip };
  }
  if (t.k === 'server') return { page: t, ip: target.ip };
  return { err: R(`${t.n} no tiene servidor web`, `${t.n} has no web server`) };
}

function webvpnLogin(lab, asa, user, pass) {
  const u = asa.asa.users[user];
  if (!u) return { err: R('Login failed: usuario no existe', 'Login failed: unknown user') };
  if (/[A-Z]/.test(user)) return { err: R('Login failed. En Packet Tracer los usuarios con mayúsculas no entran (lo apuntaste en tu lab: crea los usuarios en minúscula).', 'Login failed. In Packet Tracer usernames with capital letters fail (create them in lowercase).') };
  if (pass !== '1234') return { err: R('Login failed: contraseña incorrecta (en estos labs es 1234)', 'Login failed: wrong password (it is 1234 in these labs)') };
  const list = asa.asa.gp[u.gp];
  const url = list && asa.asa.bm[list.toLowerCase()];
  return { user, list, bookmarks: url ? [{ title: list, url }] : [] };
}

// tests: [src, dst, expectOk, hint]; svc: [src, service, dst, expectOk, hint] (ssh/telnet log in as admin)
const SCENARIOS = {
  'Dia1': { es: 'Día 1: dos ASA 5505 con DHCP, WebVPN y routers "alternativos"', en: 'Day 1: two ASA 5505 firewalls with DHCP, WebVPN and "alternative" routers',
    tests: [['facturas', '192.168.20.8', true], ['facturas', '192.168.20.21', true], ['facturas', 'INTERNET', false], ['INTERNET', 'facturas', false], ['ALTERNATIVAS', '192.168.90.26', true], ['PC3', '192.168.50.31', true]] },
  'PRUEBAS_1 VPN': { es: 'VPN IPsec entre MADRID y MALAGA (la que funciona)', en: 'IPsec site-to-site VPN MADRID - MALAGA (working)',
    tests: [['PC0', '192.168.2.2', true, 'enc'], ['PC0(1)', '192.168.1.2', true, 'enc']] },
  'EJERCICIO ASA_VPN_1': { es: 'Ejercicio ASA + VPN (la VPN no levanta: descubre por qué)', en: 'ASA + VPN exercise (the VPN does not come up: find out why)',
    tests: [['NOMINAS', 'FACTURAS', true], ['INTERMEDIARIO', '192.168.16.25', false, 'fase 1'], ['PC2', '192.168.14.23', false]] },
  'ARREGLAR VPN4': { es: 'Arreglar VPN: lab roto a propósito (examen tipo)', en: 'Fix the VPN: broken on purpose (exam style)',
    tests: [['MATILDE', '192.168.20.2', false, 'puerta de enlace'], ['EUGENIO', '192.168.30.2', false, 'propia IP']] },
  'VPN-LISTAS DE CONTROL DE ACCESO': { es: 'Tres sedes (MADRID, PARIS, BRUSELAS) con VPN y listas de acceso', en: 'Three sites (MADRID, PARIS, BRUSSELS) with VPN and access lists',
    tests: [['PC0', '170.170.0.2', true, 'enc'], ['PC0', '10.0.0.2', true], ['ANA', '10.0.0.2', true]] },
  'SIMULACRO EXAMEN CIBER ASIR 2026-2027': { es: 'Simulacro de examen: ASA + VPN + WiFi AAA + IoT', en: 'Mock exam: ASA + VPN + WiFi AAA + IoT',
    tests: [['PC0', '192.168.33.2', true], ['ERNESTO', '192.168.71.4', true], ['MATILDE', '192.168.71.4', false], ['PC4', '192.168.81.20', false, 'crypto map']] },
  'SIMULACRO EXAMEN (arreglado)': { es: 'Simulacro de examen ARREGLADO: VPN, rutas WiFi, bookmark y seguridad MAC', en: 'Mock exam FIXED: VPN, WiFi routes, bookmark and port security',
    tests: [['PC4', '192.168.81.20', true, 'enc'], ['sergio', 'pablo', true], ['pablo', '192.168.17.2', true], ['MATILDE', '192.168.71.4', false]], web: ['MATILDE', 'https://192.168.81.1', 'claudio', 'https://192.168.71.3'] },
  'WIFI_mt': { es: 'WiFi WPA2-Enterprise con servidor AAA (RADIUS) + IoT', en: 'WPA2-Enterprise WiFi with AAA (RADIUS) server + IoT',
    tests: [['MATILDE', 'REMIGIO', true], ['ANA', 'MATILDE', true], ['ISABEL', '192.168.1.2', true]] },
  'IOT_REPASO_mt': { es: 'Repaso IoT: 8 redes WiFi con AAA y dos routers', en: 'IoT review: 8 WiFi networks with AAA and two routers',
    tests: [['Laptop0', 'Laptop2', true], ['Laptop9', 'Laptop5', true]] },
  'asa1': { es: 'ASA con WebVPN: usuarios alejandro y pepa', en: 'ASA with WebVPN: users alejandro and pepa',
    tests: [['nominas', 'facturas', true], ['PC6', '192.168.90.26', true], ['INTERNET', 'nominas', false]], web: ['INTERNET', 'https://192.168.90.1', 'alejandro', 'https://192.168.20.21'] },
  // Cisco Packet Tracer (redes) class
  'Premier_dia': { es: 'Día 1: dos PCs, un switch y un router', en: 'Day one: two PCs, a switch and a router',
    tests: [['PC0', 'PC1', true], ['PC0', '192.168.1.1', true]] },
  'ejemplo ssh': { es: 'Ejemplo de SSH: entrar al router y al switch', en: 'SSH example: log in to the router and the switch',
    tests: [['PC0', '192.168.1.254', true]], svc: [['PC0', 'ssh', '192.168.1.1', true], ['PC0', 'ssh', '192.168.1.254', true], ['PC0', 'telnet', '192.168.1.1', false, 'transport input']] },
  'Ejercicio1_james': { es: 'Ejercicio 1: 3 routers con rutas estáticas (todos con todos)', en: 'Exercise 1: 3 routers with static routes (everyone reaches everyone)',
    tests: [['PC0', '192.168.3.2', true], ['PC9', '192.168.5.4', true], ['PC12', '192.168.6.2', true]] },
  'Ejercicio2_mt (carpeta Ejercicio1)': { es: 'Ejercicio 2 con RIP: 4 routers en anillo + ruta estática R1 → R4 → R3 → R2', en: 'Exercise 2 with RIP: 4 routers in a ring + static route R1 → R4 → R3 → R2',
    tests: [['PC0', '192.168.3.2', true], ['PC0', '192.168.1.2', true], ['PC18', '192.168.6.1', false, 'ARP'], ['PC21', '192.168.6.2', false, 'ningún router']] },
  'Ejercicio2_mt': { es: 'Ejercicio 2: RIP y OSPF a la vez (gana OSPF) + ruta estática', en: 'Exercise 2: RIP and OSPF together (OSPF wins) + static route',
    tests: [['PC0', '192.168.40.3', true], ['PC0', '192.168.50.3', true], ['PC4', '192.168.60.3', true]] },
  'ejercicio3_mt': { es: 'Ejercicio 3: OSPF entre 3 routers (faltan el SSH y las ACL)', en: 'Exercise 3: OSPF between 3 routers (SSH and ACLs still to do)',
    tests: [['PC0', '192.168.6.2', true], ['PC14', '192.168.4.4', true]] },
  'SSH_mt': { es: 'OSPF + SSH en 3 routers y 6 switches', en: 'OSPF + SSH on 3 routers and 6 switches',
    tests: [['PC0', '192.168.4.2', true], ['PC10', '192.168.2.1', false, 'propia IP'], ['PC11', '192.168.2.2', false]], svc: [['PC0', 'ssh', '192.168.6.1', true], ['PC6', 'ssh', '192.168.6.254', true]] },
  'EJER_REPASO_OSPF_VLAN_SWMULTICAPA_mt': { es: 'Repaso: router-on-a-stick (VLAN 10 a 90) + OSPF entre 3 routers', en: 'Review: router-on-a-stick (VLANs 10 to 90) + OSPF between 3 routers',
    tests: [['PC6', '192.168.70.2', true], ['PC0', '192.168.90.2', true], ['PC3', 'PC5', true], ['PC6', '192.168.90.254', false, 'puerta de enlace']], svc: [['PC11', 'ssh', '192.168.90.254', true]] },
  'James-Macalintal-Laude-VLSM': { es: 'VLSM de 172.16.0.0/16 + router-on-a-stick + rutas estáticas + SSH solo para ADMIN', en: 'VLSM of 172.16.0.0/16 + router-on-a-stick + static routes + SSH for ADMIN only',
    tests: [['PC0', '172.16.2.147', true], ['PC4', '172.16.1.3', true], ['PC8', '172.16.2.66', true]], svc: [['PC2', 'ssh', '172.16.0.1', true], ['PC0', 'ssh', '172.16.0.1', false, 'access-class']] },
  'James-Macalintal-Laude-1': { es: 'Switches multicapa: VLAN + SVI + puertos enrutados + OSPF + SSH + ACL', en: 'Multilayer switches: VLANs + SVIs + routed ports + OSPF + SSH + ACLs',
    tests: [['VLAN10', '192.168.90.2', true], ['VLAN40', '192.168.10.2', false, 'ARP'], ['VLAN50', '192.168.70.2', true]], svc: [['VLAN50', 'http', '192.168.70.2', false, 'ACL_8_2'], ['VLAN50', 'http', '192.168.80.2', true], ['VLAN10', 'ssh', '192.168.10.1', true]] },
  'JAMES-MACALINTAL-LAUDE-EJERCICIO-RESUMEN-1-EVALUACION': { es: 'Evaluación: 4 switches multicapa en malla, rutas estáticas, SSH solo ADMIN y ACL', en: 'Assessment: 4 multilayer switches in a mesh, static routes, SSH for ADMIN only and ACLs',
    tests: [['PC0', '192.168.80.2', true], ['PC7', '192.168.100.1', false, 'puerta de enlace'], ['PC4', '192.168.120.3', true]],
    svc: [['PC0', 'http', '192.168.80.2', false, 'BLOCK-10-2-TO-80'], ['PC1', 'http', '192.168.80.2', true], ['PC4', 'ssh', '192.168.30.1', true], ['PC0', 'ssh', '192.168.10.1', false, 'access-class']] },
};

function resolveDst(lab, s) { const d = lab.devs[s]; return d ? (d.L3[0] || {}).ip : s; }

function selfTest(labsRaw) {
  const res = [];
  for (const raw of labsRaw) {
    const sc = SCENARIOS[raw.id]; if (!sc) continue;
    const lab = buildLab(raw);
    for (const [s, t, want, hint] of sc.tests) {
      const p = pingText(lab, lab.devs[s], resolveDst(lab, t), 'es');
      let pass = p.ok === want;
      if (hint === 'enc') pass = pass && p.enc;
      else if (hint) pass = pass && (p.why || '').includes(hint);
      res.push([pass, `${raw.id}: ${s} -> ${t} expect ${want ? 'OK' : 'FAIL'}${hint ? ' (' + hint + ')' : ''} got ${p.ok ? 'OK' : 'FAIL'}${p.why ? ' | ' + p.why : ''}`]);
    }
    for (const [s, svc, t, want, hint] of sc.svc || []) {
      const dst = resolveDst(lab, t);
      const r = ['ssh', 'telnet'].includes(svc) ? remoteLogin(lab, lab.devs[s], svc, 'admin', dst) : service(lab, lab.devs[s], svc, dst);
      const why = r.why ? r.why.es : '';
      res.push([!!r.ok === want && (!hint || why.includes(hint)), `${raw.id}: ${s} ${svc} -> ${t} expect ${want ? 'OK' : 'FAIL'}${hint ? ' (' + hint + ')' : ''} got ${r.ok ? 'OK' : 'FAIL'}${why ? ' | ' + why : ''}`]);
    }
    if (sc.web) {
      const [s, url, user, expect] = sc.web;
      const b = browse(lab, lab.devs[s], url);
      const l = b.portal && webvpnLogin(lab, b.portal, user, '1234');
      const got = l && l.bookmarks[0] && l.bookmarks[0].url;
      const fetch = got && browse(lab, b.portal, got);
      res.push([got === expect && !!(fetch && fetch.page), `${raw.id}: WebVPN ${user} -> ${got || JSON.stringify(b.err || (l && l.err))}`]);
    }
  }
  return res;
}

if (typeof module !== 'undefined') module.exports = { buildLab, pingText, tracertText, showText, browse, webvpnLogin, SCENARIOS, selfTest, resolveDst, echo, service, testText, remoteLogin, SVC };
