import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { createEnvDocument, isDirectEntry, stageHotPatch } from '../src/index.js'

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

test('stageHotPatch re-downloads a payload that cannot be decrypted', async () => {
	const stagingPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'haven-stage-'))
	try {
		let downloads = 0
		const updater = {
			async downloadHotPatch(version, outputPath) {
				downloads += 1
				await fs.promises.writeFile(outputPath, 'x'.repeat(32))
			},
			async decryptHotPatch(inputPath, outputPath) {
				if (downloads === 1) throw new Error('bad decrypt')
				await fs.promises.writeFile(outputPath, 'zip')
			},
			unzip(zipPath, outputPath) {
				fs.mkdirSync(path.join(outputPath, 'build'), { recursive: true })
			}
		}

		const extractedPath = await stageHotPatch(updater, '2.1.15', stagingPath, 2)

		assert.equal(downloads, 2)
		assert.equal(extractedPath, path.join(stagingPath, 'extracted'))
		assert.equal(
			fs.existsSync(path.join(extractedPath, 'build')),
			true,
			'the retry must leave the extracted build behind'
		)
	} finally {
		await fs.promises.rm(stagingPath, { recursive: true, force: true })
	}
})

test('stageHotPatch reports the last staging failure', async () => {
	const stagingPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'haven-stage-'))
	try {
		const updater = {
			async downloadHotPatch(version, outputPath) {
				await fs.promises.writeFile(outputPath, 'x'.repeat(32))
			},
			async decryptHotPatch() {
				throw new Error('bad decrypt')
			},
			unzip() {
				throw new Error('unreachable')
			}
		}

		await assert.rejects(stageHotPatch(updater, '2.1.15', stagingPath, 2), {
			message: /Failed to stage hot patch 2\.1\.15/
		})
	} finally {
		await fs.promises.rm(stagingPath, { recursive: true, force: true })
	}
})
