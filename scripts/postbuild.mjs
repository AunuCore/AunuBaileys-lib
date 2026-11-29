// Post-build steps for the dual ESM + CommonJS package layout:
// 1. Stamp each output tree with its module-system marker so Node treats
//    dist/esm/*.js as ESM and dist/cjs/*.js as CommonJS regardless of the
//    root package.json "type" field.
// 2. Give the CommonJS tree .d.cts declaration copies so TypeScript under
//    moduleResolution node16/nodenext resolves require() types correctly.
import { copyFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const walk = (dir, fn) => {
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry)
		if (statSync(full).isDirectory()) {
			walk(full, fn)
		} else {
			fn(full)
		}
	}
}

writeFileSync('dist/esm/package.json', JSON.stringify({ type: 'module' }, null, 2) + '\n')
writeFileSync('dist/cjs/package.json', JSON.stringify({ type: 'commonjs' }, null, 2) + '\n')

walk('dist/cjs', (file) => {
	if (file.endsWith('.d.ts')) {
		copyFileSync(file, file.replace(/\.d\.ts$/, '.d.cts'))
	}
})

console.log('postbuild: module markers + .d.cts copies written')
