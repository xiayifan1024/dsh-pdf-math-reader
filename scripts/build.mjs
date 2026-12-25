/**
 * Build the browser half into one module-loader artifact.
 *
 * The Host serves only the final `client.js`; React and the JSX runtime stay in
 * the Harness browser module table as externals.
 */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildClientArtifact } from './build-lib.mjs'

const { artifact, root } = await buildClientArtifact({ dev: process.env.PMR_DEV === '1' })
const output = join(root, 'client.js')
await writeFile(output, artifact)
console.log(`wrote ${output} (${Buffer.byteLength(artifact)} bytes)`)
