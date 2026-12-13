import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import AdmZip from 'adm-zip'

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 10 * 60_000
const DEFAULT_RETRIES = 5
const DEFAULT_RETRY_DELAY_MS = 1_000
const MAX_RETRY_DELAY_MS = 20_000
const RETRY_JITTER_MS = 250

function sleep(milliseconds) {
	return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function backoffDelay(baseDelayMs, attempt) {
	const exponential = Math.min(baseDelayMs * 2 ** attempt, MAX_RETRY_DELAY_MS)
	return (
		exponential + Math.floor(Math.random() * Math.min(exponential, RETRY_JITTER_MS))
	)
}

function retryableError(message, options) {
	const error = new Error(message, options)
	error.retryable = true
	return error
}

function isRetryableError(error) {
	for (let current = error; current; current = current.cause) {
		if (current.retryable !== undefined) return current.retryable
		if (
			current.name === 'TimeoutError' ||
			current.name === 'AbortError' ||
			current instanceof TypeError ||
			[
				'ECONNRESET',
				'ETIMEDOUT',
				'EAI_AGAIN',
				'ENOTFOUND',
				'ECONNREFUSED'
			].includes(current.code) ||
			current.code?.startsWith('UND_ERR_')
		) {
			return true
		}
	}
	return false
}

export function validateApiUrl(value) {
	let url
	try {
		url = new URL(value)
	} catch (error) {
		throw new Error(`Invalid HAVEN_API_URL: ${value}`, { cause: error })
	}

	if (!['http:', 'https:'].includes(url.protocol)) {
		throw new Error('HAVEN_API_URL must use http or https')
	}
	if (url.username || url.password || url.search || url.hash) {
		throw new Error('HAVEN_API_URL must not contain credentials, query, or fragment')
	}

	url.pathname = `${url.pathname.replace(/\/+$/, '')}/`
	return url
}

export function validateVersion(value) {
	if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
		throw new Error(
			'Upstream version must be a non-empty string of at most 128 characters'
		)
	}
	if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(value)) {
		throw new Error(`Invalid upstream version: ${JSON.stringify(value)}`)
	}
	if (
		value.endsWith('.') ||
		value.endsWith('-') ||
		value.includes('..') ||
		value.includes('@{') ||
		value.endsWith('.lock')
	) {
		throw new Error(`Upstream version is not safe for paths and tags: ${value}`)
	}
	return value
}

export class HavenNodeUpdater {
	constructor(apiUrl, options = {}) {
		this.apiUrl = validateApiUrl(apiUrl)
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
		this.downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS
		this.retries = options.retries ?? DEFAULT_RETRIES
		this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
	}

	buildUrl(endpoint, searchParams = {}) {
		const relativeEndpoint = endpoint.replace(/^\/+/, '')
		const url = new URL(relativeEndpoint, this.apiUrl)
		for (const [key, value] of Object.entries(searchParams)) {
			url.searchParams.set(key, value)
		}
		return url
	}

	async fetchWithRetry(url, options = {}) {
		const timeoutMs = options.timeoutMs ?? this.timeoutMs
		const retries = options.retries ?? this.retries
		const handle = options.handle ?? ((response) => response)
		let lastError

		for (let attempt = 0; attempt <= retries; attempt += 1) {
			try {
				const response = await fetch(url, {
					signal: AbortSignal.timeout(timeoutMs),
					headers: {
						accept: options.accept ?? '*/*',
						...options.headers
					}
				})
				if (!response.ok) {
					const error = new Error(
						`HTTP ${response.status} ${response.statusText} for ${url}`
					)
					error.retryable =
						response.status === 408 ||
						response.status === 429 ||
						response.status >= 500
					const retryAfterSeconds = Number(response.headers.get('retry-after'))
					if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
						error.retryAfterMs = Math.min(
							retryAfterSeconds * 1_000,
							MAX_RETRY_DELAY_MS
						)
					}
					throw error
				}
				return await handle(response)
			} catch (error) {
				lastError = error
				if (!isRetryableError(error) || attempt === retries) break
				await sleep(
					error.retryAfterMs ?? backoffDelay(this.retryDelayMs, attempt)
				)
			}
		}

		throw new Error(`Request failed after ${retries + 1} attempt(s): ${url}`, {
			cause: lastError
		})
	}

	async fetchJson(endpoint, requiredFields = []) {
		const url = this.buildUrl(endpoint)
		try {
			// Parse inside the retry loop: a truncated or HTML error body that still
			// came back as 200 is a transient upstream failure, not a fatal one.
			return await this.fetchWithRetry(url, {
				accept: 'application/json',
				handle: async (response) => {
					let data
					try {
						data = await response.json()
					} catch (error) {
						throw retryableError('Response body is not valid JSON', {
							cause: error
						})
					}
					if (!data || typeof data !== 'object' || Array.isArray(data)) {
						throw retryableError('Response body is not a JSON object')
					}
					for (const field of requiredFields) {
						if (!Object.hasOwn(data, field)) {
							throw retryableError(
								`Required field "${field}" not found in response`
							)
						}
					}
					return data
				}
			})
		} catch (error) {
			throw new Error(`Failed to fetch JSON from ${url}`, { cause: error })
		}
	}

	async getLatestVersion() {
		try {
			const data = await this.fetchJson('static/jmapp3apk/version.json', [
				'version'
			])
			return validateVersion(data.version)
		} catch (error) {
			throw new Error('Failed to get latest version', { cause: error })
		}
	}

	async getEncryptKey() {
		try {
			const data = await this.fetchJson('static/jmapp3apk/encrypt_key.json', [
				'keyHex',
				'ivHex'
			])
			if (
				typeof data.keyHex !== 'string' ||
				!/^[0-9a-fA-F]{64}$/.test(data.keyHex)
			) {
				throw new Error(
					'AES-256-CBC keyHex must contain exactly 64 hexadecimal characters'
				)
			}
			if (typeof data.ivHex !== 'string' || !/^[0-9a-fA-F]{32}$/.test(data.ivHex)) {
				throw new Error(
					'AES-256-CBC ivHex must contain exactly 32 hexadecimal characters'
				)
			}
			return { key: data.keyHex, iv: data.ivHex }
		} catch (error) {
			throw new Error('Failed to get encryption key', { cause: error })
		}
	}

	async downloadHotPatch(version, outputPath) {
		validateVersion(version)
		const url = this.buildUrl('static/jmapp3apk/build.enc', { v: version })
		const temporaryPath = `${outputPath}.part`
		await fs.promises.mkdir(path.dirname(outputPath), { recursive: true })
		let lastError

		for (let attempt = 0; attempt <= this.retries; attempt += 1) {
			try {
				const response = await this.fetchWithRetry(url, {
					timeoutMs: this.downloadTimeoutMs,
					retries: 0,
					// Ask for the raw bytes so content-length describes the body and a
					// truncated download can be detected instead of failing later at
					// decryption.
					headers: { 'accept-encoding': 'identity' }
				})
				if (!response.body) throw new Error('Download response has no body')
				await pipeline(
					Readable.fromWeb(response.body),
					fs.createWriteStream(temporaryPath, { flags: 'wx' })
				)
				const stats = await fs.promises.stat(temporaryPath)
				if (stats.size === 0)
					throw retryableError('Downloaded hot patch is empty')
				// The payload is AES-CBC ciphertext, so a complete body is always a
				// multiple of the 16-byte block size. This CDN does not send
				// content-length, so this is what catches a cut-off download.
				if (stats.size % 16 !== 0) {
					throw retryableError(
						`Downloaded hot patch is ${stats.size} bytes, not a whole AES block multiple`
					)
				}
				const expectedSize = Number(response.headers.get('content-length'))
				if (
					Number.isFinite(expectedSize) &&
					expectedSize > 0 &&
					stats.size !== expectedSize
				) {
					throw retryableError(
						`Downloaded ${stats.size} of ${expectedSize} bytes`
					)
				}
				await fs.promises.rename(temporaryPath, outputPath)
				return
			} catch (error) {
				lastError = error
				await fs.promises.rm(temporaryPath, { force: true }).catch(() => {})
				if (!isRetryableError(error) || attempt === this.retries) break
				await sleep(
					error.retryAfterMs ?? backoffDelay(this.retryDelayMs, attempt)
				)
			}
		}

		throw new Error(`Failed to download hot patch ${version}`, { cause: lastError })
	}

	async decryptHotPatch(inputPath, outputPath) {
		try {
			const { key, iv } = await this.getEncryptKey()
			const encryptedData = await fs.promises.readFile(inputPath)
			const decipher = crypto.createDecipheriv(
				'aes-256-cbc',
				Buffer.from(key, 'hex'),
				Buffer.from(iv, 'hex')
			)
			const decrypted = Buffer.concat([
				decipher.update(encryptedData),
				decipher.final()
			])
			if (!decrypted.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
				throw new Error('Decrypted data does not have a ZIP file signature')
			}
			await fs.promises.writeFile(outputPath, decrypted, { flag: 'wx' })
		} catch (error) {
			throw new Error(`Failed to decrypt hot patch ${inputPath}`, { cause: error })
		}
	}

	unzip(inputPath, outputPath) {
		try {
			const zip = new AdmZip(inputPath)
			const entries = zip.getEntries()
			if (entries.length === 0) throw new Error('ZIP archive is empty')
			for (const entry of entries) {
				const name = entry.entryName.replace(/\\/g, '/')
				if (
					name.startsWith('/') ||
					/^[A-Za-z]:/.test(name) ||
					name.split('/').includes('..')
				) {
					throw new Error(`Unsafe ZIP entry: ${entry.entryName}`)
				}
			}
			fs.mkdirSync(outputPath, { recursive: true })
			zip.extractAllTo(outputPath, true)
			const manifestPath = path.join(outputPath, 'build', 'asset-manifest.json')
			if (!fs.statSync(manifestPath).isFile()) {
				throw new Error('ZIP does not contain build/asset-manifest.json')
			}
		} catch (error) {
			throw new Error(`Failed to extract hot patch ${inputPath}`, { cause: error })
		}
	}
}
