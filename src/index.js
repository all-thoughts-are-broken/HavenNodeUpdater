import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { HavenNodeUpdater } from './HavenNodeUpdater.js'
import { EnvExtractor } from './EnvExtractor.js'

const projectPath = process.cwd()
const apiUrl = process.env.HAVEN_API_URL || 'https://www.cdnbea.net'

function formatError(error) {
	const messages = []
	for (let current = error; current; current = current.cause) {
		messages.push(current instanceof Error ? current.message : String(current))
	}
	return messages.join('\nCaused by: ')
}

export function createEnvDocument(version, env) {
	const sortedEnv = Object.fromEntries(
		Object.entries(env).sort(([left], [right]) => left.localeCompare(right, 'en'))
	)
	return {
		schemaVersion: 1,
		version,
		env: sortedEnv
	}
}

const STAGING_ATTEMPTS = 2

function delay(milliseconds) {
	return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

// A download can arrive intact at the HTTP level yet be unusable (this CDN
// streams without content-length, so a cut-off body only shows up when
// decryption fails). Re-fetch the whole payload once before giving up.
export async function stageHotPatch(updater, version, stagingPath, attempts) {
	const maxAttempts = attempts ?? STAGING_ATTEMPTS
	const encryptedPath = path.join(stagingPath, `${version}.enc`)
	const zipPath = path.join(stagingPath, `${version}.zip`)
	const extractedPath = path.join(stagingPath, 'extracted')
	let lastError

	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
		try {
			await updater.downloadHotPatch(version, encryptedPath)
			await updater.decryptHotPatch(encryptedPath, zipPath)
			updater.unzip(zipPath, extractedPath)
			return extractedPath
		} catch (error) {
			lastError = error
			await Promise.all([
				fs.promises.rm(encryptedPath, { force: true }),
				fs.promises.rm(zipPath, { force: true }),
				fs.promises.rm(extractedPath, { recursive: true, force: true })
			])
			if (attempt === maxAttempts) break
			console.error(
				`Staging attempt ${attempt}/${maxAttempts} failed, retrying: ${error.message}`
			)
			await delay(1_000)
		}
	}

	throw new Error(`Failed to stage hot patch ${version}`, { cause: lastError })
}

async function writeEnvOutput(outputPath, version, env) {
	const document = createEnvDocument(version, env)
	const temporaryPath = path.join(
		path.dirname(outputPath),
		`.${path.basename(outputPath)}.${process.pid}.${Date.now()}.tmp`
	)
	await fs.promises.mkdir(path.dirname(outputPath), { recursive: true })
	try {
		await fs.promises.writeFile(
			temporaryPath,
			`${JSON.stringify(document, null, 2)}\n`,
			{
				flag: 'wx'
			}
		)
		await fs.promises.rename(temporaryPath, outputPath)
	} catch (error) {
		await fs.promises.rm(temporaryPath, { force: true }).catch(() => {})
		throw new Error(`Failed to atomically write ${outputPath}`, { cause: error })
	}
}

export async function main(args = process.argv.slice(2)) {
	const allowedArguments = new Set(['--check-version'])
	const unknownArgument = args.find((argument) => !allowedArguments.has(argument))
	if (unknownArgument) throw new Error(`Unknown argument: ${unknownArgument}`)

	const updater = new HavenNodeUpdater(apiUrl)
	const version = await updater.getLatestVersion()
	if (args.includes('--check-version')) {
		process.stdout.write(`${version}\n`)
		return { version, outputPath: null }
	}

	const tempRoot = path.join(projectPath, 'temp')
	await fs.promises.mkdir(tempRoot, { recursive: true })
	const stagingPath = await fs.promises.mkdtemp(path.join(tempRoot, '.haven-update-'))
	try {
		const extractedPath = await stageHotPatch(updater, version, stagingPath)
		const buildPath = path.join(extractedPath, 'build')
		const env = EnvExtractor.extractUniqueFromBuild(buildPath)
		if (typeof env.REACT_APP_VERSION !== 'string') {
			throw new Error(
				'Extracted environment does not contain a string REACT_APP_VERSION'
			)
		}
		if (env.REACT_APP_VERSION !== version) {
			throw new Error(
				`Version mismatch: upstream is ${version}, environment is ${env.REACT_APP_VERSION}`
			)
		}

		const outputPath = path.join(projectPath, 'dist', 'env.json')
		await writeEnvOutput(outputPath, version, env)
		console.log(`Updated version ${version}`)
		console.log(`Output: ${outputPath}`)
		return { version, outputPath }
	} finally {
		await fs.promises
			.rm(stagingPath, { recursive: true, force: true })
			.catch((error) => {
				console.error(
					`Failed to clean staging directory ${stagingPath}: ${error.message}`
				)
				process.exitCode = 1
			})
	}
}

export function isDirectEntry(moduleUrl, argvEntry = process.argv[1]) {
	if (!argvEntry) return false
	try {
		return fileURLToPath(moduleUrl) === path.resolve(argvEntry)
	} catch {
		return moduleUrl === pathToFileURL(path.resolve(argvEntry)).href
	}
}

if (isDirectEntry(import.meta.url)) {
	void main().catch((error) => {
		console.error(formatError(error))
		process.exitCode = 1
	})
}
