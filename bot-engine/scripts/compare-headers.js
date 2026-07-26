/**
 * compare-headers.js
 *
 * Playwright ile aşağıdaki endpoint'leri ziyaret eder ve tüm ağ detaylarını kaydeder:
 *   1. https://tls.peet.ws/api/all         — TLS JA3/JA4, HTTP/2 fingerprint
 *   2. https://httpbin.org/anything         — Request headers (tam liste)
 *   3. https://visa.vfsglobal.com/tur/en/nld — VFS ana sayfa headers
 *   4. https://visa.vfsglobal.com/tur/en/nld/login — VFS login redirect zinciri
 *
 * Chrome için: aynı URL'leri tarayıcıda aç, F12 > Network > Headers ile karşılaştır.
 * TLS için: https://tls.peet.ws adresini Chrome'da ziyaret et, JSON çıktısını kaydet.
 *
 * Çıktı: debug-dumps/header-comparison/
 *   playwright-tls.json
 *   playwright-httpbin.json
 *   playwright-request-headers.json   (her URL için)
 *   playwright-response-headers.json  (her URL için)
 *   redirect-chain.json
 *   comparison-report.txt
 */

require('dotenv').config()
const { chromium } = require('playwright')
const fs   = require('fs')
const path = require('path')
const https = require('https')

const OUT_DIR = path.join(__dirname, '..', 'debug-dumps', 'header-comparison')
fs.mkdirSync(OUT_DIR, { recursive: true })

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

const TARGETS = [
  { key: 'tls',         url: 'https://tls.peet.ws/api/all',                    label: 'TLS Fingerprint (JA3/JA4/HTTP2)' },
  { key: 'httpbin',     url: 'https://httpbin.org/anything',                    label: 'Request Headers (httpbin)'       },
  { key: 'vfs_home',   url: 'https://visa.vfsglobal.com/tur/en/nld',           label: 'VFS Ana Sayfa'                   },
  { key: 'vfs_login',  url: 'https://visa.vfsglobal.com/tur/en/nld/login',     label: 'VFS Login (redirect zinciri)'    },
]

// ─────────────────────────────────────────────────────────────────────────────
// Yardımcı: tüm redirect zincirini yakala
// ─────────────────────────────────────────────────────────────────────────────
function captureRedirectChain(page) {
  const chain = []
  page.on('request',  req  => {
    if (['document', 'other'].includes(req.resourceType())) {
      chain.push({
        type:    'REQUEST',
        url:     req.url(),
        method:  req.method(),
        headers: req.headers(),
      })
    }
  })
  page.on('response', resp => {
    const status = resp.status()
    if (['document', 'other'].includes(resp.request().resourceType())) {
      chain.push({
        type:    'RESPONSE',
        url:     resp.url(),
        status,
        headers: resp.headers(),
        isRedirect: status >= 300 && status < 400,
      })
    }
  })
  return chain
}

// ─────────────────────────────────────────────────────────────────────────────
// Yardımcı: tek URL için tam req+resp headers yakalama
// ─────────────────────────────────────────────────────────────────────────────
async function captureHeaders(page, url) {
  const records = []

  const handler = (resp) => {
    records.push({
      url:             resp.url(),
      status:          resp.status(),
      requestHeaders:  resp.request().headers(),
      responseHeaders: resp.headers(),
    })
  }
  page.on('response', handler)

  let resp = null
  try {
    resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.waitForTimeout(3000)
  } catch (e) {
    console.error(`  [HATA] ${url}: ${e.message}`)
  }

  page.off('response', handler)
  return records
}

// ─────────────────────────────────────────────────────────────────────────────
// Ana karşılaştırma
// ─────────────────────────────────────────────────────────────────────────────
async function main() {
  console.log('═══════════════════════════════════════════════════════════')
  console.log('  Header Karşılaştırma — Playwright vs Chrome')
  console.log('═══════════════════════════════════════════════════════════')
  console.log(`  Çıktı: ${OUT_DIR}\n`)

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
      '--window-size=1366,768',
    ],
  })

  const context = await browser.newContext({
    userAgent:        USER_AGENT,
    viewport:         { width: 1366, height: 768 },
    locale:           'tr-TR',
    timezoneId:       'Europe/Istanbul',
    extraHTTPHeaders: { 'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7' },
  })

  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined })
    Object.defineProperty(navigator, 'plugins',   { get: () => [1, 2, 3, 4, 5] })
    window.chrome = { runtime: {} }
  })

  // Trace başlat
  await context.tracing.start({ screenshots: true, snapshots: true })

  const page = await context.newPage()

  const allResults = {}
  const redirectChain = []

  // ── 1. Redirect zinciri yakalayıcısını kur ─────────────────────────────────
  page.on('request', req => {
    if (['document', 'other'].includes(req.resourceType())) {
      redirectChain.push({
        type: 'REQUEST', url: req.url(),
        method: req.method(), headers: req.headers(),
      })
    }
  })
  page.on('response', resp => {
    const status = resp.status()
    if (['document', 'other'].includes(resp.request().resourceType())) {
      redirectChain.push({
        type: 'RESPONSE', url: resp.url(), status,
        headers: resp.headers(),
        isRedirect: status >= 300 && status < 400,
      })
    }
  })

  // ── 2. Her hedefi ziyaret et ───────────────────────────────────────────────
  for (const target of TARGETS) {
    console.log(`\n▶ ${target.label}`)
    console.log(`  URL: ${target.url}`)

    const records = []
    const handler = (resp) => {
      records.push({
        url:             resp.url(),
        status:          resp.status(),
        statusText:      resp.statusText(),
        requestHeaders:  resp.request().headers(),
        responseHeaders: resp.headers(),
        postData:        resp.request().postData(),
      })
    }
    page.on('response', handler)

    try {
      const resp = await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 30000 })
      await page.waitForTimeout(2000)

      // TLS ve httpbin için JSON body'yi de çek
      let bodyJson = null
      if (target.key === 'tls' || target.key === 'httpbin') {
        try {
          bodyJson = await page.evaluate(() => {
            try { return JSON.parse(document.body.innerText) } catch (_) { return document.body.innerText }
          })
        } catch (_) {}
      }

      allResults[target.key] = {
        label:   target.label,
        url:     target.url,
        records,
        bodyJson,
      }

      const mainRecord = records.find(r => r.url === target.url || r.url.startsWith(target.url))
      if (mainRecord) {
        console.log(`  HTTP ${mainRecord.status}`)
        console.log(`  Request Headers (${Object.keys(mainRecord.requestHeaders).length}):`)
        for (const [k, v] of Object.entries(mainRecord.requestHeaders)) {
          console.log(`    ${k}: ${v}`)
        }
        console.log(`  Response Headers (${Object.keys(mainRecord.responseHeaders).length}):`)
        for (const [k, v] of Object.entries(mainRecord.responseHeaders)) {
          console.log(`    ${k}: ${v}`)
        }
      }

      if (bodyJson && target.key === 'tls') {
        console.log('\n  ── TLS Fingerprint ──')
        if (bodyJson.tls) {
          console.log(`  JA3 : ${bodyJson.tls.ja3 ?? 'N/A'}`)
          console.log(`  JA4 : ${bodyJson.tls.ja4 ?? 'N/A'}`)
          console.log(`  Cipher Suites: ${(bodyJson.tls.ciphers ?? []).join(', ')}`)
        }
        if (bodyJson.http_version) {
          console.log(`  HTTP Version: ${bodyJson.http_version}`)
        }
        if (bodyJson.http2) {
          console.log(`  HTTP/2 Settings: ${JSON.stringify(bodyJson.http2.sent_frames ?? {})}`)
          console.log(`  HTTP/2 Priority: ${JSON.stringify(bodyJson.http2.akamai_fingerprint_hash ?? 'N/A')}`)
        }
      }

    } catch (e) {
      console.error(`  [HATA] ${e.message}`)
      allResults[target.key] = { label: target.label, url: target.url, error: e.message, records }
    }

    page.off('response', handler)
  }

  // ── 3. Trace kaydet ────────────────────────────────────────────────────────
  const tracePath = path.join(OUT_DIR, 'trace.zip')
  await context.tracing.stop({ path: tracePath })
  console.log(`\n✓ trace.zip → ${tracePath}`)

  await browser.close()

  // ── 4. Dosyalara yaz ───────────────────────────────────────────────────────
  fs.writeFileSync(
    path.join(OUT_DIR, 'playwright-all-results.json'),
    JSON.stringify(allResults, null, 2), 'utf8'
  )
  fs.writeFileSync(
    path.join(OUT_DIR, 'playwright-redirect-chain.json'),
    JSON.stringify(redirectChain, null, 2), 'utf8'
  )

  // TLS özel dosya
  if (allResults.tls?.bodyJson) {
    fs.writeFileSync(
      path.join(OUT_DIR, 'playwright-tls.json'),
      JSON.stringify(allResults.tls.bodyJson, null, 2), 'utf8'
    )
  }

  // httpbin özel dosya
  if (allResults.httpbin?.bodyJson) {
    fs.writeFileSync(
      path.join(OUT_DIR, 'playwright-httpbin.json'),
      JSON.stringify(allResults.httpbin.bodyJson, null, 2), 'utf8'
    )
  }

  // ── 5. Karşılaştırma raporu ────────────────────────────────────────────────
  const report = buildReport(allResults, redirectChain)
  const reportPath = path.join(OUT_DIR, 'comparison-report.txt')
  fs.writeFileSync(reportPath, report, 'utf8')

  console.log('\n═══════════════════════════════════════════════════════════')
  console.log(report)
  console.log('═══════════════════════════════════════════════════════════')
  console.log(`\n✓ Tüm dosyalar: ${OUT_DIR}`)
  console.log('\n── Chrome ile karşılaştırma için ──────────────────────────')
  console.log('1. Chrome\'da https://tls.peet.ws adresini aç')
  console.log('   → Sağ tık > Farklı Kaydet > chrome-tls.json olarak kaydet')
  console.log('   → playwright-tls.json ile JA3/JA4/ciphers karşılaştır')
  console.log()
  console.log('2. Chrome\'da F12 > Network > visa.vfsglobal.com/tur/en/nld/login aç')
  console.log('   → İlk isteğe tıkla > Headers sekmesi')
  console.log('   → playwright-redirect-chain.json ile request headers karşılaştır')
  console.log()
  console.log('3. Trace Viewer için:')
  console.log(`   npx playwright show-trace "${tracePath}"`)
}

function buildReport(results, chain) {
  const lines = []
  lines.push('PLAYWRIGHT HEADER KARŞILAŞTIRMA RAPORU')
  lines.push('='.repeat(60))
  lines.push('')

  // TLS
  const tls = results.tls?.bodyJson
  if (tls) {
    lines.push('── TLS FİNGERPRİNT (Playwright) ──────────────────────────')
    lines.push(`JA3      : ${tls.tls?.ja3       ?? 'N/A'}`)
    lines.push(`JA4      : ${tls.tls?.ja4       ?? 'N/A'}`)
    lines.push(`JA3 Hash : ${tls.tls?.ja3_hash  ?? 'N/A'}`)
    lines.push(`TLS Vers : ${tls.tls?.tls_version ?? 'N/A'}`)
    lines.push(`Ciphers  : ${(tls.tls?.ciphers ?? []).join(', ')}`)
    lines.push(`Extensions: ${(tls.tls?.extensions ?? []).map(e => e.name ?? e).join(', ')}`)
    if (tls.http2) {
      lines.push(`HTTP/2 Akamai FP Hash : ${tls.http2.akamai_fingerprint_hash ?? 'N/A'}`)
      lines.push(`HTTP/2 Sent Frames    : ${JSON.stringify(tls.http2.sent_frames ?? {})}`)
    }
    lines.push(`HTTP Version : ${tls.http_version ?? 'N/A'}`)
    lines.push('')
    lines.push('📌 NOT: Real Chrome JA3 genellikle farklıdır.')
    lines.push('   chrome://version → Build bilgisi ile TLS farklılıklarını karşılaştırın.')
    lines.push('')
  }

  // Httpbin request headers
  const httpbin = results.httpbin?.bodyJson
  if (httpbin?.headers) {
    lines.push('── PLAYWRIGHT REQUEST HEADERS (httpbin) ──────────────────')
    for (const [k, v] of Object.entries(httpbin.headers)) {
      lines.push(`  ${k}: ${v}`)
    }
    lines.push('')

    // Kritik header kontrolleri
    lines.push('── KRİTİK HEADER ANALİZİ ─────────────────────────────────')
    const h = httpbin.headers
    check(lines, 'User-Agent',       h['User-Agent'],       'Chrome/124')
    check(lines, 'Sec-CH-UA',        h['Sec-Ch-Ua'],        '"Chromium"')
    check(lines, 'Sec-CH-UA-Mobile', h['Sec-Ch-Ua-Mobile'], '?0')
    check(lines, 'Accept-Language',  h['Accept-Language'],  'tr-TR')
    check(lines, 'sec-fetch-dest',   h['Sec-Fetch-Dest'],   'document')
    check(lines, 'sec-fetch-mode',   h['Sec-Fetch-Mode'],   'navigate')
    check(lines, 'sec-fetch-site',   h['Sec-Fetch-Site'],   'none')
    check(lines, 'sec-fetch-user',   h['Sec-Fetch-User'],   '?1')
    check(lines, 'Accept-Encoding',  h['Accept-Encoding'],  'gzip')
    lines.push('')
  }

  // VFS redirect zinciri
  const vfsEntries = chain.filter(c => c.url && c.url.includes('visa.vfsglobal.com'))
  if (vfsEntries.length > 0) {
    lines.push('── VFS LOGIN REDIRECT ZİNCİRİ ────────────────────────────')
    for (const e of vfsEntries) {
      if (e.type === 'RESPONSE') {
        lines.push(`  ${e.status} ${e.isRedirect ? '→ YÖNLENDİRME' : '  SONUÇ'} | ${e.url}`)
        if (e.headers['location'])   lines.push(`     location: ${e.headers['location']}`)
        if (e.headers['cf-ray'])     lines.push(`     cf-ray: ${e.headers['cf-ray']}`)
        if (e.headers['server'])     lines.push(`     server: ${e.headers['server']}`)
        if (e.headers['x-bot-score']) lines.push(`     x-bot-score: ${e.headers['x-bot-score']}`)
      }
    }
    lines.push('')
  }

  // İlk farklılık
  lines.push('── İLK FARKLILIĞIN TEŞHİSİ ──────────────────────────────')
  lines.push('')
  const vfsLoginEntry = chain.find(c =>
    c.type === 'RESPONSE' && c.url && c.url.includes('/login') && c.status === 403
  )
  if (vfsLoginEntry) {
    lines.push('✗ VFS Login sayfasında HTTP 403 alındı.')
    const server = vfsLoginEntry.headers['server'] ?? 'N/A'
    const cfRay  = vfsLoginEntry.headers['cf-ray'] ?? 'N/A'
    lines.push(`  server : ${server}`)
    lines.push(`  cf-ray : ${cfRay}`)
    lines.push('')
    if (cfRay !== 'N/A') {
      lines.push('  → Cloudflare, bu isteği bot olarak işaretledi (cf-ray var).')
      lines.push('  → Olası sebepler:')
      lines.push('    1. TLS JA3/JA4 fingerprint, Cloudflare\'ın headless listesinde')
      lines.push('    2. HTTP/2 SETTINGS frame öncelikleri gerçek Chrome\'dan farklı')
      lines.push('    3. Sec-CH-UA / Client Hints eksik veya tutarsız')
      lines.push('    4. navigator.webdriver=undefined olsa da CDP bağlantısı tespit ediliyor')
    }
  } else {
    lines.push('VFS login sayfasında 403 gözlemlenmedi (başka bir engel olabilir).')
  }

  lines.push('')
  lines.push('── SONUÇ ─────────────────────────────────────────────────')
  lines.push('Bu raporu Chrome karşılaştırması ile tamamlamak için:')
  lines.push('  chrome-tls.json → JA3/JA4 farklıysa: TLS fingerprint sorunu')
  lines.push('  Headers karşılaştırması → Sec-CH-UA eksikse: Client Hints sorunu')
  lines.push('  HTTP/2 fingerprint farklıysa: SETTINGS frame sorunu')

  return lines.join('\n')
}

function check(lines, name, value, expected) {
  const present = value !== undefined && value !== null
  const correct = present && value.toString().includes(expected)
  const icon    = !present ? '✗ EKSİK' : correct ? '✓ OK' : '⚠ FARKLI'
  lines.push(`  ${icon.padEnd(9)} ${name}: ${value ?? '(yok)'}`)
}

main().catch(e => { console.error(e.message); process.exit(1) })
