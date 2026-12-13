import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
	HavenNodeUpdater,
	validateApiUrl,
	validateVersion
} from '../src/HavenNodeUpdater.js'

// Hot patches are AES-CBC ciphertext, so test payloads stay block aligned.
const PAYLOAD = '0123456789abcdef0123456789abcdef'

test('validateApiUrl normalizes valid HTTP URLs', () => {
	assert.equal(
		validateApiUrl('https://example.com/api').href,
		'https://example.com/api/'
	)
	assert.equal(validateApiUrl('http://example.com///').href, 'http://example.com/')
})

test('validateApiUrl rejects unsupported or unsafe URLs', () => {
	for (const value of [
		'not a URL',
		'file:///tmp/api',
		'https://user@example.com',
		'https://example.com/?token=x',
		'https://example.com/#fragment'
	]) {
		assert.throws(() => validateApiUrl(value))
	}
})

test('buildUrl keeps the API base path and encodes search parameters', () => {
	const updater = new HavenNodeUpdater('https://example.com/api/')
	assert.equal(
		updater.buildUrl('/versions/latest', { version: '2.0.0 beta' }).href,
		'https://example.com/api/versions/latest?version=2.0.0+beta'
	)
})

test('validateVersion accepts safe release identifiers', () => {
	for (const version of ['2.0.33', 'v2.0.0-beta_1', '2026-08-24']) {
		assert.equal(validateVersion(version), version)
	}
})

test('validateVersion rejects unsafe path and Git tag values', () => {
	for (const version of [
		'',
		'../escape',
		'2.0.0/',
		'2.0.0.',
		'2.0.0-',
		'version@{1',
		'index.lock',
		'a'.repeat(129)
	]) {
		assert.throws(() => validateVersion(version))
	}
})

test('fetchWithRetry retries retryable failures and returns success', async (t) => {
	let calls = 0
	t.mock.method(globalThis, 'fetch', async () => {
		calls += 1
		if (calls === 1)
			return new Response('', { status: 503, statusText: 'Unavailable' })
		return new Response('ok')
	})

	const updater = new HavenNodeUpdater('https://example.com', {
		timeoutMs: 1_000,
		retries: 1,
		retryDelayMs: 0
	})
	const response = await updater.fetchWithRetry(updater.buildUrl('status'))
	assert.equal(await response.text(), 'ok')
	assert.equal(calls, 2)
})

test('fetchWithRetry rides out a burst of gateway errors', async (t) => {
	let calls = 0
	t.mock.method(globalThis, 'fetch', async () => {
		calls += 1
		if (calls <= 3)
			return new Response('error code: 502', {
				status: 502,
				statusText: 'Bad Gateway'
			})
		return new Response('{"version":"2.1.15"}', {
			headers: { 'content-type': 'application/json' }
		})
	})

	const updater = new HavenNodeUpdater('https://example.com', { retryDelayMs: 0 })
	const data = await updater.fetchJson('static/jmapp3apk/version.json', ['version'])
	assert.equal(data.version, '2.1.15')
	assert.equal(calls, 4)
})

test('fetchWithRetry honours Retry-After on rate limiting', async (t) => {
	let calls = 0
	const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
		calls += 1
		if (calls === 1)
			return new Response('', {
				status: 429,
				statusText: 'Too Many Requests',
				headers: { 'retry-after': '0.01' }
			})
		return new Response('ok')
	})

	const updater = new HavenNodeUpdater('https://example.com', {
		retries: 1,
		retryDelayMs: 60_000
	})
	const startedAt = Date.now()
	const response = await updater.fetchWithRetry(updater.buildUrl('status'))
	assert.equal(await response.text(), 'ok')
	assert.equal(calls, 2)
	assert.ok(Date.now() - startedAt < 5_000, 'Retry-After must override the backoff')
	assert.equal(fetchMock.mock.callCount(), 2)
})

test('fetchJson retries a malformed body and then succeeds', async (t) => {
	let calls = 0
	t.mock.method(globalThis, 'fetch', async () => {
		calls += 1
		if (calls === 1) {
			// what the CDN serves when its own gateway hiccups
			return new Response('<html>error code: 502</html>', {
				headers: { 'content-type': 'application/json' }
			})
		}
		if (calls === 2) return new Response('{"unexpected":true}')
		return new Response('{"version":"2.1.15"}')
	})

	const updater = new HavenNodeUpdater('https://example.com', { retryDelayMs: 0 })
	const data = await updater.fetchJson('static/jmapp3apk/version.json', ['version'])
	assert.equal(data.version, '2.1.15')
	assert.equal(calls, 3)
})

test('fetchWithRetry does not retry non-retryable HTTP failures', async (t) => {
	const fetchMock = t.mock.method(
		globalThis,
		'fetch',
		async () => new Response('', { status: 404, statusText: 'Not Found' })
	)
	const updater = new HavenNodeUpdater('https://example.com', { retries: 2 })

	let error
	try {
		await updater.fetchWithRetry(updater.buildUrl('missing'))
		assert.fail('expected fetchWithRetry to reject')
	} catch (caught) {
		error = caught
	}
	assert.match(error.message, /after 3 attempt\(s\)/)
	assert.match(error.cause.message, /HTTP 404/)
	assert.equal(fetchMock.mock.callCount(), 1)
})

test('downloadHotPatch cleans a failed body and retries the complete download', async (t) => {
	const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'haven-download-'))
	t.after(() => fs.promises.rm(directory, { recursive: true, force: true }))
	const outputPath = path.join(directory, 'build.enc')
	let calls = 0
	t.mock.method(globalThis, 'fetch', async () => {
		calls += 1
		if (calls === 1) {
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('partial'))
						const error = new TypeError('terminated')
						error.cause = { code: 'ECONNRESET' }
						controller.error(error)
					}
				})
			)
		}
		await assert.rejects(fs.promises.access(`${outputPath}.part`))
		return new Response(PAYLOAD)
	})

	const updater = new HavenNodeUpdater('https://example.com', {
		downloadTimeoutMs: 1_000,
		retries: 1,
		retryDelayMs: 0
	})
	await updater.downloadHotPatch('2.0.33', outputPath)

	assert.equal(calls, 2)
	assert.equal(await fs.promises.readFile(outputPath, 'utf8'), PAYLOAD)
	await assert.rejects(fs.promises.access(`${outputPath}.part`))
})

test('downloadHotPatch retries a body shorter than content-length', async (t) => {
	const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'haven-download-'))
	t.after(() => fs.promises.rm(directory, { recursive: true, force: true }))
	const outputPath = path.join(directory, 'build.enc')
	let calls = 0
	t.mock.method(globalThis, 'fetch', async () => {
		calls += 1
		if (calls === 1) {
			return new Response(PAYLOAD.slice(0, 16), {
				headers: { 'content-length': '32' }
			})
		}
		return new Response(PAYLOAD, { headers: { 'content-length': '32' } })
	})

	const updater = new HavenNodeUpdater('https://example.com', {
		retries: 1,
		retryDelayMs: 0
	})
	await updater.downloadHotPatch('2.0.33', outputPath)

	assert.equal(calls, 2)
	assert.equal(await fs.promises.readFile(outputPath, 'utf8'), PAYLOAD)
	await assert.rejects(fs.promises.access(`${outputPath}.part`))
})

test('downloadHotPatch does not retry non-retryable HTTP failures', async (t) => {
	const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'haven-download-'))
	t.after(() => fs.promises.rm(directory, { recursive: true, force: true }))
	const fetchMock = t.mock.method(
		globalThis,
		'fetch',
		async () => new Response('', { status: 404, statusText: 'Not Found' })
	)
	const updater = new HavenNodeUpdater('https://example.com', {
		retries: 2,
		retryDelayMs: 0
	})

	await assert.rejects(
		updater.downloadHotPatch('2.0.33', path.join(directory, 'build.enc'))
	)
	assert.equal(fetchMock.mock.callCount(), 1)
})
