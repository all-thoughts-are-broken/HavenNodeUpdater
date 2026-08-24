import fs from 'node:fs'
import path from 'node:path'
import * as parser from '@babel/parser'
import traverse from '@babel/traverse'
import * as t from '@babel/types'

const ENV_KEY_PATTERN =
	/^(?:REACT_APP_[A-Z0-9_]+|NODE_ENV|PUBLIC_URL|WDS_SOCKET_(?:HOST|PATH|PORT)|FAST_REFRESH)$/
const CANDIDATE_MARKERS = ['REACT_APP_', 'NODE_ENV', 'PUBLIC_URL']
const OMIT_VALUE = Symbol('omit-value')

function sortedObject(value) {
	if (Array.isArray(value)) return value.map(sortedObject)
	if (!value || typeof value !== 'object') return value
	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, sortedObject(value[key])])
	)
}

export class EnvExtractor {
	constructor(code, sourceName = '<unknown>') {
		this.code = code
		this.sourceName = sourceName
	}

	extract() {
		const candidates = []
		let ast
		try {
			ast = parser.parse(this.code, {
				sourceType: 'unambiguous',
				errorRecovery: false
			})
		} catch (error) {
			throw new Error(`Failed to parse JavaScript asset ${this.sourceName}`, {
				cause: error
			})
		}

		traverse(ast, {
			ObjectExpression: (objectPath) => {
				const keys = this.getStaticKeys(objectPath.node)
				const reactKeys = keys.filter((key) => key.startsWith('REACT_APP_'))
				if (
					reactKeys.length === 0 ||
					!keys.some((key) => key === 'NODE_ENV' || key === 'PUBLIC_URL')
				) {
					return
				}

				const value = this.parseObjectExpression(objectPath.node)
				const env = Object.fromEntries(
					Object.entries(value).filter(
						([key, entryValue]) =>
							ENV_KEY_PATTERN.test(key) && entryValue !== OMIT_VALUE
					)
				)
				const score =
					(env.REACT_APP_VERSION === undefined ? 0 : 10_000) +
					Object.keys(env).filter((key) => key.startsWith('REACT_APP_'))
						.length *
						10 +
					(env.NODE_ENV === undefined ? 0 : 2) +
					(env.PUBLIC_URL === undefined ? 0 : 1)
				candidates.push({
					value: sortedObject(env),
					score,
					source: this.sourceName,
					location: objectPath.node.loc?.start ?? null
				})
			}
		})

		return candidates
	}

	getStaticKeys(node) {
		const keys = []
		for (const property of node.properties) {
			if (!t.isObjectProperty(property) && !t.isObjectMethod(property)) continue
			const key = this.getPropertyKey(property)
			if (key !== null) keys.push(key)
		}
		return keys
	}

	getPropertyKey(property) {
		if (property.computed) {
			if (t.isStringLiteral(property.key) || t.isNumericLiteral(property.key)) {
				return String(property.key.value)
			}
			return null
		}
		if (t.isIdentifier(property.key)) return property.key.name
		if (t.isStringLiteral(property.key) || t.isNumericLiteral(property.key)) {
			return String(property.key.value)
		}
		return null
	}

	parseObjectExpression(node) {
		const result = {}
		for (const property of node.properties) {
			if (t.isSpreadElement(property)) {
				throw this.dynamicValueError(property, 'spread property')
			}
			if (!t.isObjectProperty(property) || property.computed) {
				throw this.dynamicValueError(property, 'method or computed property')
			}
			const key = this.getPropertyKey(property)
			if (key === null)
				throw this.dynamicValueError(property, 'unknown property key')
			result[key] = this.parseValue(property.value)
		}
		return result
	}

	parseValue(node) {
		if (t.isStringLiteral(node)) return node.value
		if (t.isNumericLiteral(node)) return node.value
		if (t.isBooleanLiteral(node)) return node.value
		if (t.isNullLiteral(node)) return null
		if (t.isIdentifier(node) && node.name === 'undefined') return OMIT_VALUE
		if (
			t.isUnaryExpression(node) &&
			node.operator === 'void' &&
			t.isNumericLiteral(node.argument) &&
			node.argument.value === 0
		) {
			return OMIT_VALUE
		}
		if (t.isUnaryExpression(node) && ['+', '-', '!'].includes(node.operator)) {
			if (t.isNumericLiteral(node.argument)) {
				if (node.operator === '!') return !node.argument.value
				return node.operator === '-' ? -node.argument.value : node.argument.value
			}
			if (node.operator === '!' && t.isBooleanLiteral(node.argument)) {
				return !node.argument.value
			}
		}
		if (t.isArrayExpression(node)) {
			if (
				node.elements.some(
					(element) => element === null || t.isSpreadElement(element)
				)
			) {
				throw this.dynamicValueError(node, 'array hole or spread')
			}
			return node.elements.map((element) => {
				const value = this.parseValue(element)
				if (value === OMIT_VALUE) {
					throw this.dynamicValueError(element, 'undefined array value')
				}
				return value
			})
		}
		if (t.isObjectExpression(node)) return this.parseObjectExpression(node)
		throw this.dynamicValueError(node, node.type)
	}

	dynamicValueError(node, description) {
		const location = node?.loc?.start
		const suffix = location ? ` at ${location.line}:${location.column}` : ''
		return new Error(
			`Environment candidate in ${this.sourceName} contains unsupported dynamic value (${description})${suffix}`
		)
	}

	static extractUniqueFromBuild(buildPath) {
		const manifestPath = path.join(buildPath, 'asset-manifest.json')
		let manifest
		try {
			manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
		} catch (error) {
			throw new Error(`Failed to read asset manifest ${manifestPath}`, {
				cause: error
			})
		}
		if (!manifest.files || typeof manifest.files !== 'object') {
			throw new Error('asset-manifest.json does not contain a files object')
		}

		const assets = [
			...new Set(
				Object.values(manifest.files).filter(
					(value) => typeof value === 'string' && /\.js(?:$|\?)/.test(value)
				)
			)
		].sort()
		if (assets.length === 0)
			throw new Error('asset-manifest.json lists no JavaScript assets')

		const candidates = []
		for (const asset of assets) {
			const pathname = asset.split(/[?#]/, 1)[0].replace(/^\/+/, '')
			const assetPath = path.resolve(buildPath, pathname)
			const relative = path.relative(buildPath, assetPath)
			if (relative.startsWith('..') || path.isAbsolute(relative)) {
				throw new Error(`JavaScript asset escapes build directory: ${asset}`)
			}
			let code
			try {
				code = fs.readFileSync(assetPath, 'utf8')
			} catch (error) {
				throw new Error(`Failed to read manifest JavaScript asset ${assetPath}`, {
					cause: error
				})
			}
			if (!CANDIDATE_MARKERS.some((marker) => code.includes(marker))) continue
			candidates.push(...new EnvExtractor(code, pathname).extract())
		}

		if (candidates.length === 0) {
			throw new Error(
				'No hard-coded environment object found in manifest JavaScript assets'
			)
		}
		candidates.sort((left, right) => right.score - left.score)
		const best = candidates.filter(
			(candidate) => candidate.score === candidates[0].score
		)
		const uniqueValues = new Map(
			best.map((candidate) => [JSON.stringify(candidate.value), candidate])
		)
		if (best.length !== 1 || uniqueValues.size !== 1) {
			const locations = best
				.map(
					(candidate) =>
						`${candidate.source}:${candidate.location?.line ?? '?'}:${candidate.location?.column ?? '?'}`
				)
				.join(', ')
			throw new Error(
				`Environment candidate is ambiguous at score ${best[0].score}: ${locations}`
			)
		}
		return best[0].value
	}
}
