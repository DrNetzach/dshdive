import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync,readdirSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
const root=fileURLToPath(new URL('../',import.meta.url))
const pkg=JSON.parse(readFileSync(join(root,'package.json')))
const tgz=join(root,'dist',pkg.name+'-'+pkg.version+'.tgz')
const run=(...args)=>execFileSync(process.execPath,args,{cwd:root,windowsHide:true,stdio:'inherit'})
const preview=process.argv.includes('--preview')
const tests=readdirSync(join(root,'tests')).filter(f=>f.endsWith('.test.mjs')).map(f=>'tests/'+f)
if (preview && process.argv.length!==3) throw Error('Expected --preview alone')
run('scripts/pack-bundle.mjs')
run('--test',...tests.filter(f=>!preview || f!=='tests/native-hotkey.test.mjs'))
run('scripts/ui-smoke.mjs','--offline')
run('scripts/host-smoke.mjs',tgz)
run('scripts/m1-e2e.mjs','--install-only')
run('scripts/bench.mjs')
if (preview) {
  console.log('PREVIEW ONLY · installation, non-native tests and offline panel. M1 NOT certified.')
} else {
  run('scripts/ui-smoke.mjs')
  run('scripts/host-smoke.mjs','--native',tgz)
  const hash=createHash('sha256').update(readFileSync(tgz)).digest('hex')
  run('scripts/check-m1-evidence.mjs','acceptance/release-'+pkg.version+'/m1-evidence.json',hash)
  console.log('M1 strict checks passed for '+hash)
}
