import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { EnvExtractor } from '../src/EnvExtractor.js'

const envSource = (version = '2.0.33') => `({
	NODE_ENV: 'production',
	PUBLIC_URL: '',
	REACT_APP_VERSION: '${version}',
	REACT_APP_API: 'https://example.com',
	IGNORED: 'not-env'
})`

async function withBuild(t, files) {
	const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'haven-extractor-'))
	t.after(() => fs.promises.rm(root, { recursive: true, force: true }))
	const buildPath = path.join(root, 'build')
	await fs.promises.mkdir(buildPath, { recursive: true })
	await fs.promises.writeFile(
		path.join(buildPath, 'asset-manifest.json'),
		JSON.stringify({
			files: Object.fromEntries(Object.keys(files).map((name) => [name, name]))
		})
	)
	for (const [name, content] of Object.entries(files)) {
		const filePath = path.join(buildPath, name)
		await fs.promises.mkdir(path.dirname(filePath), { recursive: true })
		await fs.promises.writeFile(filePath, content)
	}
	return buildPath
}

test('extract finds an environment object and filters ordinary properties', () => {
	const candidates = new EnvExtractor(envSource(), 'main.js').extract()
	assert.equal(candidates.length, 1)
	assert.deepEqual(candidates[0].value, {
		NODE_ENV: 'production',
		PUBLIC_URL: '',
		REACT_APP_API: 'https://example.com',
		REACT_APP_VERSION: '2.0.33'
	})
})

test('extract does not report ordinary objects with marker-like values', () => {
	const code = `({ label: 'REACT_APP_VERSION', mode: 'NODE_ENV', url: 'PUBLIC_URL' })`
	assert.deepEqual(new EnvExtractor(code).extract(), [])
})

test('repeated extract calls are independent and deterministic', () => {
	const extractor = new EnvExtractor(envSource())
	assert.deepEqual(extractor.extract(), extractor.extract())
	assert.equal(extractor.extract().length, 1)
})

test('extract rejects dynamic values in environment candidates', () => {
	const code = `({ NODE_ENV: 'production', REACT_APP_VERSION: getVersion() })`
	assert.throws(
		() => new EnvExtractor(code, 'dynamic.js').extract(),
		/dynamic value.*CallExpression/
	)
})

test('extract rejects array holes', () => {
	const code = `({ NODE_ENV: 'production', REACT_APP_VERSION: '1', REACT_APP_LIST: [1,,3] })`
	assert.throws(
		() => new EnvExtractor(code, 'holes.js').extract(),
		/array hole or spread/
	)
})

test('extractUniqueFromBuild reads JavaScript assets from a temporary manifest', async (t) => {
	const buildPath = await withBuild(t, {
		'static/js/main.js': envSource()
	})
	assert.deepEqual(EnvExtractor.extractUniqueFromBuild(buildPath), {
		NODE_ENV: 'production',
		PUBLIC_URL: '',
		REACT_APP_API: 'https://example.com',
		REACT_APP_VERSION: '2.0.33'
	})
})

test('extractUniqueFromBuild selects one uniquely best candidate', async (t) => {
	const buildPath = await withBuild(t, {
		'main.js': `${envSource()}\n;({ NODE_ENV: 'test', REACT_APP_OTHER: 'x' })`
	})
	assert.equal(
		EnvExtractor.extractUniqueFromBuild(buildPath).REACT_APP_VERSION,
		'2.0.33'
	)
})

test('extractUniqueFromBuild rejects equally scored duplicate candidates', async (t) => {
	const buildPath = await withBuild(t, {
		'a.js': envSource(),
		'b.js': envSource()
	})
	assert.throws(() => EnvExtractor.extractUniqueFromBuild(buildPath), /ambiguous/)
})

test('extractUniqueFromBuild rejects equally scored distinct candidates', async (t) => {
	const buildPath = await withBuild(t, {
		'a.js': envSource('1.0.0'),
		'b.js': envSource('2.0.0')
	})
	assert.throws(() => EnvExtractor.extractUniqueFromBuild(buildPath), /ambiguous/)
})
