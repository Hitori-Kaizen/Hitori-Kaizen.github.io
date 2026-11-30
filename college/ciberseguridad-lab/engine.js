// Packet Tracer lab simulator engine (no DOM). Works in the browser and in node (for the self-test).
// Models what these labs need: L2 segments, DHCP, WPA2-Enterprise/RADIUS, static routing,
// ASA security levels, IPsec site-to-site (ISAKMP/transform-set/crypto ACL checks), ASA WebVPN.
// shortcut: switches are one flat VLAN and there is no NAT/ACL filtering on routers; upgrade if a lab needs it.

const ip2n = s => s.split('.').reduce((a, b) => a * 256 + (+b), 0);
const n2ip = n => [24, 16, 8, 0].map(s => Math.floor(n / 2 ** s) % 256).join('.');
const isIP = s => /^\d{1,3}(\.\d{1,3}){3}$/.test(s || '');
const maskLen = m => ip2n(m).toString(2).replace(/0/g, '').length;
const sameNet = (a, b, m) => isIP(a) && isIP(b) && isIP(m) && (ip2n(a) ^ ip2n(b)) >>> 0 < 2 ** (32 - maskLen(m));
const wildMatch = (ip, net, wild) => { const w = ip2n(wild); return ((ip2n(ip) | w) >>> 0) === ((ip2n(net) | w) >>> 0); };
const aclMatch = (acl, s, d) => (acl || []).some(([act, sn, sw, dn, dw]) => act === 'permit' && wildMatch(s, sn, sw) && wildMatch(d, dn, dw));
const R = (es, en) => ({ es, en });

function buildLab(raw) {
  const lab = { id: raw.id, raw, devs: {}, ifs: [], notes: raw.notes, links: raw.links, wifi: [], sa: {}, tunnels: new Set(), log: [] };
  const devs = JSON.parse(JSON.stringify(raw.devs));
  devs.forEach(d => { lab.devs[d.n] = d; d.L3 = []; });
  const wiredPort = {};
  raw.links.forEach(([a, pa, b, pb]) => { wiredPort[a] = wiredPort[a] || pa; wiredPort[b] = wiredPort[b] || pb; });

  // L2: union-find over "device|port" keys; switches and AP LAN ports are one bridge; ASA ports join their VLAN.
  const parent = {};
  const find = k => (parent[k] = parent[k] && parent[k] !== k ? find(parent[k]) : k);
  const union = (a, b) => { parent[find(a)] = find(b); };
  const key = (dn, port) => {
    const d = lab.devs[dn];
    if (!d) return dn + '|' + port;
    if (d.k === 'switch' || (d.k === 'ap' && !/internet/i.test(port))) return dn + '|*';
    if (d.k === 'asa' && /^Ethernet/.test(port)) return dn + '|Vlan' + ((d.ifs[port] || {}).vlan || '1');
    return dn + '|' + port;
  };
  raw.links.forEach(([a, pa, b, pb]) => union(key(a, pa), key(b, pb)));

  // L3 interfaces
  for (const d of devs) {
    if (d.k === 'router' || d.k === 'asa') {
      for (const [port, i] of Object.entries(d.ifs || {}))
        if (i.ip && isIP(i.ip) && i.up !== false) d.L3.push({ dev: d, port, ip: i.ip, mask: i.mask, cmap: i.cmap, sec: i.sec, nameif: i.nameif, key: key(d.n, port) });
    } else if (d.k === 'ap') {
      if (isIP(d.ip)) d.L3.push({ dev: d, port: 'LAN', ip: d.ip, mask: d.mask, key: key(d.n, 'LAN') });
    } else if (['pc', 'server', 'laptop', 'iot'].includes(d.k) && (d.ip || d.dhcp)) {
      d.L3.push({ dev: d, port: wiredPort[d.n] || 'Wireless0', ip: d.dhcp ? '' : d.ip, mask: d.dhcp ? '' : d.mask, key: null });
    }
  }
  // WiFi association (WPA2-Enterprise checks the RADIUS server's users and client key)
  const servers = devs.filter(d => d.radius);
  for (const d of devs.filter(x => ['pc', 'server', 'laptop', 'iot'].includes(x.k))) {
    const i = d.L3[0];
    if (!i || wiredPort[d.n]) { if (i) i.key = key(d.n, wiredPort[d.n]); continue; }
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
  lab.ifs = devs.flatMap(d => d.L3);
  return lab;
}

const owner = (lab, ip) => lab.ifs.find(i => i.ip === ip);
const isHost = d => ['pc', 'server', 'laptop', 'iot', 'ap'].includes(d.k);

function route(lab, d, dst) {
  if (isHost(d)) {
    const i = d.L3[0];
    if (!i || !i.ip) return { err: R(`${d.n} no tiene IP`, `${d.n} has no IP address`) };
    if (sameNet(dst, i.ip, i.mask)) return { ifc: i, nh: dst };
    if (!d.gw) return { err: R(`${d.n} no tiene puerta de enlace`, `${d.n} has no default gateway`) };
    if (!sameNet(d.gw, i.ip, i.mask)) return { err: R(`la puerta de enlace ${d.gw} de ${d.n} no está en su red (${i.ip}/${maskLen(i.mask)})`, `${d.n}'s gateway ${d.gw} is not in its own network (${i.ip}/${maskLen(i.mask)})`) };
    return { ifc: i, nh: d.gw };
  }
  let best = null;
  for (const i of d.L3) if (sameNet(dst, i.ip, i.mask) && (!best || maskLen(i.mask) > best.len)) best = { ifc: i, nh: dst, len: maskLen(i.mask) };
  for (const [net, mask, nh] of d.routes || []) {
    if (!sameNet(dst, net, mask) || (best && best.len >= maskLen(mask))) continue;
    const i = d.L3.find(x => sameNet(nh, x.ip, x.mask));
    if (i) best = { ifc: i, nh, len: maskLen(mask) };
  }
  return best || { err: R(`${d.n} no tiene ruta hacia ${dst}`, `${d.n} has no route to ${dst}`), unreach: true };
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

// Walk one packet hop by hop. Returns {ok, hops:[[fromDev,toDev,enc]], err, unreach}
function forward(lab, srcDev, src, dst) {
  let cur = srcDev, inIfc = null, enc = false;
  const hops = [], newTunnels = [];
  for (let ttl = 0; ttl < 30; ttl++) {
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
    if (!nb) return { hops, err: R(`${cur.n} no encuentra a ${r.nh} en su red (nadie responde al ARP: cable, IP o equipo apagado)`, `${cur.n} can't find ${r.nh} on its segment (no ARP reply: cable, IP or device)`), at: cur };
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

// One echo request + reply. Returns {ok, why, req, rep, routers, unreachFrom}
function echo(lab, d, dst) {
  const src = srcIpFor(lab, d, dst);
  if (!src) return { ok: false, why: R(`${d.n} no tiene IP${d.dhcpErr ? ' (no hay servidor DHCP en su red)' : d.wifiErr ? ' (no se conecta al WiFi)' : ''}`, `${d.n} has no IP`), req: { hops: [] } };
  if (!isIP(dst)) return { ok: false, why: R('IP no válida', 'invalid IP'), req: { hops: [] } };
  const req = forward(lab, d, src, dst);
  if (!req.ok) return { ok: false, why: req.err, req, unreachFrom: req.unreach ? req.at : null };
  const back = owner(lab, dst).dev;
  const rep = forward(lab, back, dst, src);
  const fresh = [...req.newTunnels, ...(rep.newTunnels || [])];
  if (!rep.ok) return { ok: false, why: R(`la ida llega, pero la respuesta no vuelve: ${rep.err.es}`, `the request arrives but the reply can't come back: ${rep.err.en}`), req, rep };
  const routers = rep.hops.filter(h => !isHost(h[1]) || h[1] === d).length - 1;
  return { ok: true, req, rep, routers, ikeWait: fresh.length > 0, fresh };
}

function pingText(lab, d, dst, lang) {
  const out = [], tries = [];
  const router = !isHost(d);
  out.push(router ? `Type escape sequence to abort.\nSending 5, 100-byte ICMP Echos to ${dst}, timeout is 2 seconds:` : `\nPinging ${dst} with 32 bytes of data:\n`);
  let marks = '', okN = 0, last;
  for (let k = 0; k < (router ? 5 : 4); k++) {
    const r = echo(lab, d, dst); last = r; tries.push(r);
    const ok = r.ok && !r.ikeWait;
    if (ok) okN++;
    if (router) marks += ok ? '!' : (r.unreachFrom ? 'U' : '.');
    else if (ok) out.push(`Reply from ${dst}: bytes=32 time<1ms TTL=${(owner(lab, dst).dev.k === 'router' || owner(lab, dst).dev.k === 'asa' ? 255 : 128) - Math.max(0, r.routers)}`);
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
  for (const [, to] of req.hops) {
    const via = lab.ifs.find(i => i.dev === to && sameNet(i.ip, src, i.mask)) || lab.ifs.find(i => i.dev === to && i.seg && route(lab, to, src).ifc === i) || to.L3[0];
    out.push(`  ${++n}   0 ms   0 ms   0 ms   ${to.L3.some(i => i.ip === dst) ? dst : via ? via.ip : '?'}`);
  }
  if (!req.ok) for (let k = 0; k < 2; k++) out.push(`  ${++n}   *      *      *      Request timed out.`);
  out.push('\nTrace complete.');
  return out.join('\n');
}

function showText(lab, d, cmd) {
  const c = cmd.trim().toLowerCase().split(/\s+/);
  const is = (...words) => words.length === c.length && words.every((w, k) => w.startsWith(c[k]));
  if (is('show', 'running-config') || is('show', 'run')) return (d.cfg || ['(no running-config)']).join('\n');
  if (is('show', 'ip', 'route')) {
    const L = ['Codes: C - connected, S - static\n'];
    d.L3.forEach(i => L.push(`C    ${n2ip(ip2n(i.ip) - (ip2n(i.ip) % 2 ** (32 - maskLen(i.mask))))}/${maskLen(i.mask)} is directly connected, ${i.port}`));
    (d.routes || []).forEach(([n, m, h]) => L.push(`S    ${n}/${maskLen(m)} [1/0] via ${h}`));
    return L.join('\n');
  }
  if (is('show', 'ip', 'interface', 'brief') || is('show', 'interface', 'ip', 'brief'))
    return ['Interface              IP-Address      Status'].concat(Object.entries(d.ifs || {}).map(([p, i]) => `${p.padEnd(22)} ${(i.ip || 'unassigned').padEnd(15)} ${i.up === false ? 'administratively down' : 'up'}`)).join('\n');
  if (is('show', 'crypto', 'isakmp', 'sa')) {
    const rows = [...lab.tunnels].filter(t => t.split(' <-> ').includes(d.n));
    return 'dst             src             state          conn-id status\n' + (rows.length ? Object.entries(lab.sa[d.n] || {}).map(([peer, p]) => `${peer.padEnd(15)} ${p.local.padEnd(15)} QM_IDLE        1001    ACTIVE`).join('\n') : '(no SA yet — send a ping that matches the crypto ACL)');
  }
  if (is('show', 'crypto', 'ipsec', 'sa')) {
    const s = lab.sa[d.n];
    if (!s) return `interface: ${(d.L3.find(i => i.cmap) || {}).port || '-'}\n    (no IPsec SA yet — ping between the two LANs first)`;
    return Object.entries(s).map(([peer, p]) => `   local crypto endpt.: ${p.local}, remote crypto endpt.:${peer}\n    #pkts encaps: ${p.enc}, #pkts encrypt: ${p.enc}, #pkts digest: ${p.enc}\n    #pkts decaps: ${p.dec}, #pkts decrypt: ${p.dec}, #pkts verify: ${p.dec}`).join('\n\n');
  }
  if (is('show', 'access-lists'))
    return Object.entries(d.acl || {}).map(([n, l]) => `Extended IP access list ${n}\n` + l.map((e, k) => `    ${(k + 1) * 10} ${e[0]} ip ${e[1]} ${e[2]} ${e[3]} ${e[4]}`).join('\n')).join('\n') || '(no access lists)';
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

if (typeof module !== 'undefined') module.exports = { buildLab, pingText, tracertText, showText, browse, webvpnLogin, SCENARIOS, selfTest, resolveDst, echo };
