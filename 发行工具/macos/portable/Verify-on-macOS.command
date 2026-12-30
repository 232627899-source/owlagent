#!/bin/bash
# Isolated hardware/VM acceptance for portable Mac packages.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
unset CDPATH
case "${1:-}" in
    -h|--help)
        printf '%s\n' 'Verify-on-macOS.command  |  macOS 14+  |  Apple silicon or Intel' \
            'Run in an extracted Mac package. Uses a temporary home and a free loopback port.' \
            '在 Mac 虚拟机或真机的解压目录中执行。临时目录独立，成功后清理。'
        exit 0 ;;
esac
[[ $# == 0 ]] || exit 2
root=$(cd -P -- "$(/usr/bin/dirname "$0")" && pwd -P)
[[ "$EUID" != 0 && "$(/usr/bin/uname -s)" == Darwin ]] || { printf '%s\n' 'Requires macOS and a standard account.' >&2; exit 2; }
cd -- "$root"
tmpbase=$(cd -P -- "${TMPDIR:-/tmp}" && pwd -P)
testdir=$(/usr/bin/mktemp -d "$tmpbase/OwlAgent-check.XXXXXXXX")
[[ "$testdir" == "$tmpbase"/OwlAgent-check.???????? && -O "$testdir" && -d "$testdir" && ! -L "$testdir" ]] || exit 1
/bin/mkdir -m 700 "$testdir/home" "$testdir/temp"
user=$(/usr/bin/id -un)
clean=(/usr/bin/env -i "HOME=$testdir/home" "USER=$user" "LOGNAME=$user" "PATH=$PATH" "TMPDIR=$testdir/temp" "LANG=en_US.UTF-8")
node="$root/runtime/node/bin/node"
launcher="$root/app/scripts/posix-launcher.mjs"
started=no
cleanup() {
    code=$?
    trap - EXIT INT TERM
    if [[ "$started" == yes ]]; then
        "${envrun[@]}" "$node" "$launcher" stop || code=1
    fi
    if [[ $code == 0 && "$testdir" == "$tmpbase"/OwlAgent-check.???????? && -O "$testdir" && ! -L "$testdir" ]]; then
        /bin/rm -rf -- "$testdir"
        printf '%s\n' 'Mac 验收通过。 Verification passed.'
    else
        printf 'Verification failed. Local diagnostics kept in %s\n' "$testdir" >&2
    fi
    exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
"${clean[@]}" /bin/bash "$root/OwlAgent.command" --check
"${clean[@]}" /bin/bash "$root/OwlAgent-server.command" --check
"${clean[@]}" /bin/bash "$root/Install-components.command" --desktop --check
"${clean[@]}" /bin/bash "$root/Install-components.command" --server --check
port=$("${clean[@]}" "$node" -e 'const s=require("node:net").createServer(); s.listen(0, "127.0.0.1",()=>{console.log(s.address().port); s.close()})')
[[ "$port" =~ ^[0-9]+$ && "$port" -ge 1024 && "$port" -le 65535 ]] || exit 1
envrun=("${clean[@]}" "OWLAGENT_APP_DATA=$testdir/home/.owlagent/app" "OWLAGENT_AGENT_DATA=$testdir/home/.owlagent/agent" "OWLAGENT_COMPONENTS_DIR=$testdir/home/.owlagent/components" "OWLAGENT_HOST=127.0.0.1" "OWLAGENT_PORT=$port")
started=yes
"${envrun[@]}" "$node" "$launcher" start --no-open
"${envrun[@]}" "$node" "$launcher" status
"${envrun[@]}" "$node" --input-type=module <<'NODE'
import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
const expected = JSON.parse(readFileSync('owlagent-version.json', 'utf8'));
assert.equal(process.platform, expected.os);
assert.equal(process.arch, expected.arch);
const base = 'http://127.0.0.1:' + process.env.OWLAGENT_PORT;
const get = async (path) => {
    const res = await fetch(base + path, { redirect: 'error', signal: AbortSignal.timeout(10000) });
    assert.equal(res.status, 200, path);
    return res;
};
assert.equal((await (await get('/api/health')).json()).product, 'OwlAgent');
assert.equal((await (await get('/api/version')).json()).buildAt, expected.builtAt);
assert.match(await (await get('/')).text(), /<html[\s>]/i);
console.log('OwlAgent', process.platform, process.arch, expected.commit, 'OK');
NODE
"${envrun[@]}" "$node" "$launcher" stop
started=no
"${envrun[@]}" "$node" -e 'const s=require("node:net").createServer(); s.listen(Number(process.env.OWLAGENT_PORT), "127.0.0.1",()=>s.close())'

