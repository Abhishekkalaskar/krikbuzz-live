import test from 'node:test';
import assert from 'node:assert';

test('health, auth, admin guard', async () => {
  Object.assign(process.env, { PORT: '3999', DB_FILE: ':memory:', TICK_MS: '100000' });
  await import('../server.js');
  const url = 'http://localhost:3999/api/';
  const post = (p, b, t) => fetch(url + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }, body: JSON.stringify(b) });
  assert.deepEqual(await (await fetch(url + 'health')).json(), { status: 'ok' });
  const { token, user } = await (await post('auth/signup', { email: 'a@b.co', password: 'password1', name: 'A', role: 'admin' })).json();
  assert.equal(user.role, 'fan');
  assert.equal((await post('matches/demo/simulate', {}, token)).status, 403);
  assert.equal((await post('matches/demo/predictions', { innings: 1, over: 1, bucket: '0-5' }, token)).status, 201);
  assert.equal((await post('matches/demo/predictions', { innings: 1, over: 1, bucket: '0-5' }, token)).status, 409);
  setImmediate(() => process.exit(0));
});
