import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchClientMetadata, publicAddress } from '../client-metadata.js';

test('client metadata fetches reach only globally routable addresses', async () => {
  for (const address of ['93.184.215.14', '2606:4700::6810:84e5']) assert.equal(publicAddress(address), true, address);
  for (const address of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '64:ff9b::7f00:1',
    '2001:db8::1',
    '2002:7f00:1::',
    'not-an-ip',
  ])
    assert.equal(publicAddress(address), false, address);
  for (const url of ['https://127.0.0.1/client.json', 'https://[::1]/client.json', 'https://localhost:1/client.json'])
    assert.equal(await fetchClientMetadata(new URL(url)), undefined, url);
});
