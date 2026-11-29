/* global fetch, URL */
// pnpm obs:traffic <url> [count]: sends a mix of requests to a deployed ForgeFlow service so
// Prometheus has real data: successful creates/reads, 404s for missing items and 422
// validation errors. Only http://127.0.0.1:<30080-30119> targets are accepted.
const [, , rawUrl, rawCount] = process.argv;
const count = Number(rawCount ?? 300);

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!rawUrl) fail('usage: pnpm obs:traffic http://127.0.0.1:<port> [count]');
const url = new URL(rawUrl);
const port = Number(url.port);
if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || port < 30080 || port > 30119) {
  fail('Only http://127.0.0.1 with a port from 30080 to 30119 is allowed');
}
if (!Number.isInteger(count) || count < 1 || count > 5000) fail('count must be 1..5000');
const base = `${url.origin}`;

const tally = new Map();
async function send(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  await res.arrayBuffer();
  const key = `${method} ${path.replace(/\/\d+$/, '/{id}')} ${res.status}`;
  tally.set(key, (tally.get(key) ?? 0) + 1);
  return res;
}

const created = [];
for (let i = 0; i < count; i++) {
  const kind = i % 10;
  if (kind < 3) {
    const res = await send('POST', '/items', { name: `item-${i}`, quantity: i % 7 });
    if (res.status === 201) created.push(i);
  } else if (kind < 6) {
    await send('GET', '/items');
  } else if (kind < 8) {
    await send('GET', `/items/${created.length > 0 ? 1 : 999999}`);
  } else if (kind === 8) {
    await send('POST', '/items', { name: '', quantity: -1 }); // 422 validation error
  } else {
    await send('GET', `/items/${900000 + i}`); // 404
  }
}

console.log(`Sent ${count} requests to ${base}`);
for (const [key, n] of [...tally.entries()].sort()) console.log(`${String(n).padStart(5)}  ${key}`);
