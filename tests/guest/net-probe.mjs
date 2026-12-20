// Network probes in the guest. Runs with Node.js as the sandbox user.
// Usage: env PROBES='[{"id":"x","kind":"fetch","url":"https://..."}, ...]' node --input-type=module - < net-probe.mjs
// Kinds:
//   fetch  { url }          -> { status, code } or { error }   (code: the JSON code of a microsandbox denial)
//   dns    { name }         -> { addresses } or { error }
//   tcp    { host, port }   -> { connected: true } or { error }
//   tls    { ip, sni }      -> { status } or { error }   (ip "@name" means: resolve name first)
//   udpdns { server, name } -> { rcode, answers } or { error }
//   secret { url, env }     -> like fetch, with "Authorization: Bearer <value of the variable env>"
//                              (in a session, the value is the placeholder of a secret)
//   env    { name }         -> { value } (the value of an environment variable in the guest)
// Output: one JSON object { <id>: <result> } on stdout.
import dgram from "node:dgram";
import dns from "node:dns";
import net from "node:net";
import tls from "node:tls";

const TIMEOUT = 10_000;

async function probeFetch({ url, headers = {} }) {
  try {
    const r = await fetch(url, {
      signal: AbortSignal.timeout(TIMEOUT),
      redirect: "manual",
      headers,
    });
    const body = await r.text();
    let code;
    try {
      code = JSON.parse(body).code;
    } catch {}
    return { status: r.status, ...(code ? { code } : {}) };
  } catch (e) {
    return { error: e.cause?.code ?? e.name };
  }
}

async function probeDns({ name }) {
  try {
    return { addresses: (await dns.promises.lookup(name, { all: true })).map((a) => a.address) };
  } catch (e) {
    return { error: e.code };
  }
}

function probeTcp({ host, port }) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port, timeout: 5000 });
    s.on("connect", () => {
      s.destroy();
      resolve({ connected: true });
    });
    s.on("timeout", () => {
      s.destroy();
      resolve({ error: "timeout" });
    });
    s.on("error", (e) => resolve({ error: e.code }));
  });
}

async function probeTls({ ip, sni }) {
  let host = ip;
  if (ip.startsWith("@")) {
    const r = await probeDns({ name: ip.slice(1) });
    if (!r.addresses) return { error: `cannot resolve ${ip.slice(1)}` };
    host = r.addresses.find((a) => a.includes(".")) ?? r.addresses[0];
  }
  return new Promise((resolve) => {
    const s = tls.connect({
      host,
      port: 443,
      servername: sni,
      rejectUnauthorized: false,
      timeout: 8000,
    });
    s.on("secureConnect", () => {
      s.write(`HEAD / HTTP/1.1\r\nHost: ${sni}\r\nConnection: close\r\n\r\n`);
      let data = "";
      s.on("data", (d) => {
        data += d;
      });
      s.on("end", () => {
        const m = /^HTTP\/1\.[01] (\d{3})/.exec(data);
        resolve(m ? { status: Number(m[1]) } : { error: "no HTTP answer" });
      });
    });
    s.on("timeout", () => {
      s.destroy();
      resolve({ error: "timeout" });
    });
    s.on("error", (e) => resolve({ error: e.code ?? e.message }));
  });
}

function probeUdpDns({ server, name }) {
  return new Promise((resolve) => {
    const s = dgram.createSocket("udp4");
    const id = Math.floor(Math.random() * 65535);
    const labels = name.split(".").flatMap((l) => [l.length, ...Buffer.from(l)]);
    const query = Buffer.from([
      id >> 8,
      id & 255,
      1,
      0,
      0,
      1,
      0,
      0,
      0,
      0,
      0,
      0,
      ...labels,
      0,
      0,
      1,
      0,
      1,
    ]);
    const timer = setTimeout(() => {
      s.close();
      resolve({ error: "no reply" });
    }, 4000);
    s.on("message", (m) => {
      clearTimeout(timer);
      s.close();
      resolve({ rcode: m[3] & 15, answers: m.readUInt16BE(6) });
    });
    s.on("error", (e) => {
      clearTimeout(timer);
      s.close();
      resolve({ error: e.code });
    });
    s.send(query, 53, server);
  });
}

const probeSecret = ({ url, env }) =>
  probeFetch({ url, headers: { authorization: `Bearer ${process.env[env] ?? ""}` } });
const probeEnv = ({ name }) => ({ value: process.env[name] ?? null });

const kinds = {
  fetch: probeFetch,
  dns: probeDns,
  tcp: probeTcp,
  tls: probeTls,
  udpdns: probeUdpDns,
  secret: probeSecret,
  env: probeEnv,
};
const probes = JSON.parse(process.env.PROBES ?? "[]");
const results = {};
await Promise.all(
  probes.map(async (p) => {
    const run = kinds[p.kind];
    results[p.id] = run ? await run(p) : { error: `unknown kind ${p.kind}` };
  }),
);
console.log(JSON.stringify(results));
