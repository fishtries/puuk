// XCTest's public drag API has one destination. Use one W3C touch source for
// the down-up-down path, keeping the finger on the screen until the final row.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';

const [app, udid] = process.argv.slice(2);
if (!app || !udid) throw new Error('Usage: node reverse-gesture.mjs <MenuFixture.app> <simulator UDID>');

async function request(method, path, body) {
  const response = await fetch('http://127.0.0.1:4723' + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const { value } = await response.json();
  if (!response.ok) throw new Error(value.message);
  return value;
}

const { sessionId } = await request('POST', '/session', {
  capabilities: { alwaysMatch: {
    platformName: 'iOS', 'appium:automationName': 'XCUITest',
    'appium:app': resolve(app), 'appium:udid': udid,
  } },
});
const session = '/session/' + sessionId;
async function element(using, value) {
  const ref = await request('POST', session + '/element', { using, value });
  return session + '/element/' + ref['element-6066-11e4-a52e-4f735466cecf'];
}
const move = (x, y, duration = 0) => ({
  type: 'pointerMove', origin: 'viewport', x: Math.round(x), y: Math.round(y), duration,
});
async function touch(actions) {
  await request('POST', session + '/actions', {
    actions: [{ type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' }, actions }],
  });
}
const down = { type: 'pointerDown', button: 0 };
const up = { type: 'pointerUp', button: 0 };

try {
  const row = await request('GET', await element('accessibility id', 'track-row') + '/rect');
  const x = Math.round(row.x + row.width / 2);
  const y = row.y + row.height / 2;
  const start = move(x, y);
  // Give XCTest a stationary point. A pause alone can be interpolated
  // into the first move and scroll the list before the long press fires.
  const hold = move(x, y, 1200);
  await touch([start, down, hold, up]);

  const destinations = {};
  for (const title of ['Share', 'Edit', 'Artist']) {
    const item = await element('-ios predicate string', 'label == "' + title + '"');
    const rect = await request('GET', item + '/rect');
    assert.ok(x >= rect.x && x <= rect.x + rect.width, title + ' must be reachable vertically');
    destinations[title] = move(x, rect.y + rect.height / 2, 450);
  }
  await touch([move(row.x + 5, row.y / 2), down, up]);
  await touch([start, down, hold, destinations.Artist, destinations.Share, destinations.Edit, up]);

  const result = await element('accessibility id', 'result');
  assert.equal(await request('GET', result + '/attribute/label'), 'Edit');
  assert.equal(await request('GET', result + '/attribute/value'), '1');
  const opened = await element('accessibility id', 'opened');
  assert.equal(await request('GET', opened + '/attribute/label'), '2');

  // Start the next hold without waiting for the cancelled drag to settle.
  const screen = await request('GET', session + '/window/rect');
  const outside = move(screen.width * 0.97, screen.height * 0.44, 600);
  await touch([start, down, hold, outside, { ...outside, duration: 400 }, up]);
  await touch([start, down, hold, destinations.Artist, destinations.Share, destinations.Edit, up]);
  assert.equal(await request('GET', result + '/attribute/label'), 'Edit');
  assert.equal(await request('GET', result + '/attribute/value'), '2');
  const closed = await element('accessibility id', 'closed');
  assert.equal(
    await request('GET', opened + '/attribute/label'),
    await request('GET', closed + '/attribute/label'),
  );
} finally {
  await request('DELETE', session);
}
