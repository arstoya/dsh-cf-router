/**
 * ensure-certificate.mjs — 按需生成测试用自签证书
 *
 * 为什么不把证书提交进仓库：公开仓库里放私钥没有任何好处，哪怕是自签的。
 * 这里在首次跑测试时用 openssl 生成到同目录（已被 .gitignore 排除）。
 *
 * 依赖 openssl：Windows 的 Git for Windows / MSYS2 自带，CI 的 ubuntu-latest 自带。
 * 找不到就抛错并说明——不要静默跳过 TLS 相关用例，那会让「测试通过」变成假象。
 *
 * ## 并发安全（2026-12-03 修复）
 *
 * `node --test` 起多个**进程**跑测试文件，而 18 个文件都会用到证书。原实现
 * 用「两端文件都存在」判断已完成，于是：
 *
 *   进程 A 开始 openssl（先写 key 再写 cert）
 *   进程 B 看到两个文件都存在 → 直接读 → 读到 A 还没写完的 cert
 *   → `ERR_OSSL_X509_KEY_VALUES_MISMATCH`
 *
 * CI 上 143 项 TLS 用例就是这么红的（Node 24 的 OpenSSL 恰好更宽松所以没暴露）。
 *
 * 现在的做法：
 *   1. 生成到**进程私有的临时目录**，成功后再用 `rename` 原子替换 —— 读的一方
 *      永远看到「完整的一对」，不会看到半成品；
 *   2. 读之前先做一次配对校验（用 `crypto.createPrivateKey` 派生公钥，
 *      与证书里的公钥逐字节比对），不匹配就重新生成；
 *   3. 用 `O_EXCL` 锁文件让并发的生成者串行化，抢不到锁就等待成品出现。
 */
import { execFileSync } from 'node:child_process'
import { existsSync as _exists } from 'node:fs'
import { createPrivateKey, createPublicKey, createHash } from 'node:crypto'
import {
  existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync, renameSync, unlinkSync,
} from 'node:fs'
import { X509Certificate } from 'node:crypto'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const KEY = join(HERE, 'localhost.key')
const CRT = join(HERE, 'localhost.crt')
const CNF = join(HERE, 'openssl.cnf')
const LOCK = join(HERE, '.cert.lock')

/** 抢锁等待上限。CI 上生成一对 2048 位 RSA 通常 < 1s。 */
const LOCK_TIMEOUT_MS = 30_000
const LOCK_POLL_MS = 50

/**
 * 找 openssl 可执行文件。
 *
 * 不能只靠 PATH 里的裸 `openssl` —— Windows 上默认没有，但 Git for Windows、
 * MSYS2、PortableGit 都会带一份。本地实测它就不在 PATH 里，而 CI 的
 * ubuntu-latest 自带。两种环境都要能跑。
 *
 * @returns {string|null}
 */
function findOpenssl() {
  // 先试 PATH
  try {
    execFileSync('openssl', ['version'], { stdio: 'pipe' })
    return 'openssl'
  } catch { /* 继续找 */ }

  const candidates = [
    'C:/Program Files/Git/usr/bin/openssl.exe',
    'C:/Program Files/Git/mingw64/bin/openssl.exe',
    'C:/Program Files/WorkBuddy/resources/vendor/PortableGit/usr/bin/openssl.exe',
    'D:/tools/git/usr/bin/openssl.exe',
    'D:/tools/git/ucrt64/bin/openssl.exe',
    '/usr/bin/openssl',
    '/usr/local/bin/openssl',
    '/opt/homebrew/bin/openssl',
  ]
  for (const c of candidates) {
    if (_exists(c)) {
      try {
        execFileSync(c, ['version'], { stdio: 'pipe' })
        return c
      } catch { /* 这份坏了，试下一个 */ }
    }
  }
  return null
}

let opensslPath = null
let opensslResolved = false

function requireOpenssl() {
  if (opensslResolved) return opensslPath
  opensslResolved = true
  opensslPath = findOpenssl()
  return opensslPath
}

let cached = null

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 校验 key 与 cert 是否配对。
 *
 * 判据是「私钥派生的公钥」与「证书里的公钥」逐字节相等。
 * 只比对文件长度或时间戳都会误判 —— 半写入的文件长度也可能恰好对。
 *
 * @param {Buffer} key
 * @param {Buffer} cert
 * @returns {boolean}
 */
function keyMatchesCert(key, cert) {
  try {
    const fromKey = createPublicKey(createPrivateKey(key))
      .export({ type: 'spki', format: 'der' })
    const fromCert = new X509Certificate(cert).publicKey
      .export({ type: 'spki', format: 'der' })
    return Buffer.compare(fromKey, fromCert) === 0
  } catch {
    // 解析失败（文件损坏 / 空文件 / 正在写）一律当作不配对
    return false
  }
}

/** 读现有的一对并校验；不完整或不配对都返回 null */
function tryReadExisting() {
  if (!existsSync(KEY) || !existsSync(CRT)) return null
  try {
    const key = readFileSync(KEY)
    const cert = readFileSync(CRT)
    if (!keyMatchesCert(key, cert)) return null
    return { key, cert }
  } catch {
    return null
  }
}

/**
 * 生成一对新证书到进程私有临时目录，然后原子替换到目标位置。
 *
 * 「原子」要分开看：`rename` 在**同一个文件系统内**是原子的，所以临时目录必须
 * 建在同一个目录下（不能用 `os.tmpdir()`，跨盘 rename 会退化成先删后拷）。
 */
function generateAtomically() {
  const staging = mkdtempSync(join(HERE, '.stage-'))
  const keyTmp = join(staging, 'localhost.key')
  const crtTmp = join(staging, 'localhost.crt')
  try {
    const openssl = requireOpenssl()
    if (!openssl) {
      throw new Error(
        '找不到 openssl，无法生成测试证书。\n'
        + 'CI（ubuntu-latest）自带；Windows 上 Git for Windows / MSYS2 / PortableGit '
        + '都带一份，装任意一个即可。\n'
        + '已探测的候选路径见 findOpenssl() 里的列表。',
      )
    }
    execFileSync(openssl, [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyTmp, '-out', crtTmp,
      '-days', '3650',
      '-config', CNF, '-extensions', 'v3',
    ], { stdio: 'pipe' })

    // 生成完先自检，避免把坏对推到公共位置
    const key = readFileSync(keyTmp)
    const cert = readFileSync(crtTmp)
    if (!keyMatchesCert(key, cert)) {
      throw new Error('openssl 生成的 key 与 cert 不匹配（生成结果自身有问题）')
    }

    // 顺序：先 key 后 cert。读的一方有配对校验兜底，中途撞上也只会重试
    renameSync(keyTmp, KEY)
    renameSync(crtTmp, CRT)
    return { key, cert }
  } finally {
    try { rmSync(staging, { recursive: true, force: true }) } catch { /* 尽力清理 */ }
  }
}

/**
 * 抢锁。成功返回 true；超时返回 false（调用方去读现成品）。
 *
 * 用 `wx` 打开（O_CREAT|O_EXCL）—— 文件系统本身保证只有一个进程能建成。
 */
function acquireLock() {
  try {
    writeFileSync(LOCK, String(process.pid), { flag: 'wx' })
    return true
  } catch (err) {
    if (/** @type {any} */ (err)?.code !== 'EEXIST') throw err
    return false
  }
}

function releaseLock() {
  try { unlinkSync(LOCK) } catch { /* 已被别的进程清掉 */ }
}

/**
 * @returns {{ key: Buffer, cert: Buffer }}
 */
export function ensureTestCertificate() {
  if (cached) return cached

  // 快路径：已有配对完好的一对，直接用（绝大多数情况）
  const existing = tryReadExisting()
  if (existing) {
    cached = existing
    return cached
  }

  const deadline = Date.now() + LOCK_TIMEOUT_MS
  for (;;) {
    if (acquireLock()) {
      try {
        // 抢到锁后**再检查一次**：可能上一个持锁者刚写好，我们不必重复生成
        const fresh = tryReadExisting()
        cached = fresh ?? generateAtomically()
        return cached
      } finally {
        releaseLock()
      }
    }

    // 没抢到锁：对方在生成，等它写完
    const waited = tryReadExisting()
    if (waited) {
      cached = waited
      return cached
    }

    if (Date.now() > deadline) {
      // 兜底：锁文件可能是上一个进程崩溃留下的僵尸锁。
      // 清掉它再抢一次；仍是别人的锁就抛错，不要静默生成 —— 那会重新引入竞态。
      try {
        const pid = Number(readFileSync(LOCK, 'utf8'))
        if (pid !== process.pid && !isProcessAlive(pid)) releaseLock()
      } catch { /* 读不到就当没锁 */ }
      if (Date.now() > deadline + 1000) {
        throw new Error(
          `等待测试证书超时（${LOCK_TIMEOUT_MS}ms）：锁文件 ${LOCK} 存在但成品一直没出现。\n` +
          '如果确认没有其它测试在跑，删掉该锁文件重试。',
        )
      }
    }

    // 同步等待：这个函数是同步 API（调用方直接解构），不能用 await。
    // 刻意不用 Atomics.wait —— 它在主线程会抛 ERR_ATOMIC_WAIT_NOT_ALLOWED。
    // 忙等的代价可以接受：只有「首次并发生成」这一种情况会走到这里，
    // 且通常几十毫秒内就结束了。
    const spinUntil = Date.now() + LOCK_POLL_MS
    while (Date.now() < spinUntil) { /* 等成品出现 */ }
  }
}

/** 粗判进程是否还活着（仅用于清理僵尸锁） */
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** 仅供测试/诊断：证书 DER 指纹 */
export function certificateFingerprint(cert) {
  return createHash('sha256').update(cert).digest('hex')
}
