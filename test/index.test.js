import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { createEnvDocument, isDirectEntry } from '../src/index.js'

test('importing the CLI module has no main side effects', () => {
	assert.equal(process.exitCode, undefined)
})

test('isDirectEntry handles Windows-style and ESM entry paths reliably', () => {
	const entryPath = path.resolve('src', 'index.js')
	assert.equal(isDirectEntry(pathToFileURL(entryPath).href, entryPath), true)
	assert.equal(
		isDirectEntry(pathToFileURL(entryPath).href, path.resolve('src', 'other.js')),
		false
	)
	assert.equal(isDirectEntry(pathToFileURL(entryPath).href, undefined), false)
})

test('createEnvDocument produces deterministic sorted output', () => {
	const first = createEnvDocument('2.0.33', { Z_KEY: 'z', A_KEY: 'a' })
	const second = createEnvDocument('2.0.33', { A_KEY: 'a', Z_KEY: 'z' })
	assert.deepEqual(first, second)
	assert.equal(
		JSON.stringify(first),
		'{"schemaVersion":1,"version":"2.0.33","env":{"A_KEY":"a","Z_KEY":"z"}}'
	)
})

test('version consistency can be checked against deterministic extraction output', () => {
	const document = createEnvDocument('2.0.33', { REACT_APP_VERSION: '2.0.33' })
	assert.equal(document.version, document.env.REACT_APP_VERSION)
})
