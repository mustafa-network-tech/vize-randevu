/**
 * VFS Global Playwright İstemcisi — Tam Teşhis Modu
 *
 * Her navigasyon adımında kapsamlı diagnostics loglanır:
 *   HTTP status, DOM metrikleri, input/form/button listeleri,
 *   CF Turnstile / session-expired / 403 tespiti, trace.zip
 *
 * Login formu bulunamazsa RETRY YAPILMAZ; debug klasörüne
 *   screenshot.png, page.html, network.json, cookies.json,
 *   localstorage.json, console.log, trace.zip
 * dosyaları kaydedilir ve bot durdurulur.
 */

const path = require('path')
const fs   = require('fs')
const { attachPageListeners } = require('./playwright-debug')
const { getVfsConfig, validateLoginPage, isSessionExpired } = require('../config/vfs-urls')

const SCREENSHOT_DIR = path.join(__dirname, '..', 'screenshots')
const DEBUG_DIR      = path.join(__dirname, '..', 'debug-dumps')
if (!fs.existsSync(SCREENSHOT_DIR)) fs.mkdirSync(SCREENSHOT_DIR, { recursive: true })
if (!fs.existsSync(DEBUG_DIR))      fs.mkdirSync(DEBUG_DIR,      { recursive: true })

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

const COOKIE_BUTTON_TEXTS = [
  'Tüm Tanımlama Bilgilerini Kabul Et',
  'Accept All Cookies', 'Accept All', 'Accept Cookies',
  'Accept', 'I Accept', 'Agree', 'Kabul Et', 'Kabul',
  'Tümünü Reddet', 'Reject All',
]
const COOKIE_CSS_SELECTORS = [
  '#onetrust-accept-btn-handler', '#onetrust-reject-all-handler',
  'button[id*="accept-all"]', 'button[id*="acceptAll"]',
  'button[class*="accept-all"]', 'button[aria-label*="Accept All"]',
  '.cookie-accept', '.accept-cookies',
]

class VfsPlaywrightClient {
  constructor(account, logger, notifyFn) {
    this.account  = account
    this.logger   = logger
    this.notifyFn = notifyFn

    this.browser  = null
    this.context  = null
    this.page     = null
    this.loggedIn = false

    this._loginSuccess       = false
    this._loginFailed        = false
    this._ipBlocked          = false
    this._slotCheckSuccess   = false
    this._captchaEncountered = false

    this._debugListeners   = null
    this._consoleErrors    = []
    this._networkResponses = []
    this._networkLog       = []   // { url, status, method, timing }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Tarayıcı başlatma — Playwright Trace aktif
  // ─────────────────────────────────────────────────────────────────────────
  async launch() {
    const { chromium } = require('playwright')

    this.browser = await chromium.launch({
      headless: process.env.PLAYWRIGHT_HEADLESS !== 'false',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-blink-features=AutomationControlled',
        '--disable-infobars',
        '--window-size=1366,768',
      ],
    })

    await this._createFreshContext()
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Temiz BrowserContext + Trace başlat
  // ─────────────────────────────────────────────────────────────────────────
  async _createFreshContext() {
    if (this.context) {
      try { await this.context.close() } catch (_) {}
      this.context = null
      this.page    = null
    }
    if (this._debugListeners) {
      try { this._debugListeners.stop() } catch (_) {}
      this._debugListeners = null
    }
    this._consoleErrors    = []
    this._networkResponses = []
    this._networkLog       = []
    this.loggedIn          = false

    this.context = await this.browser.newContext({
      userAgent:        USER_AGENT,
      viewport:         { width: 1366, height: 768 },
      locale:           'tr-TR',
      timezoneId:       'Europe/Istanbul',
      extraHTTPHeaders: { 'Accept-Language': 'tr-TR,tr;q=0.9' },
    })

    await this.context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined })
      Object.defineProperty(navigator, 'plugins',   { get: () => [1, 2, 3, 4, 5] })
      Object.defineProperty(navigator, 'languages', { get: () => ['tr-TR', 'tr'] })
      window.chrome = { runtime: {} }
    })

    // ── Playwright Trace başlat ──────────────────────────
    await this.context.tracing.start({
      screenshots: true,
      snapshots:   true,
      sources:     false,
    })

    this.page = await this.context.newPage()

    await this.page.route(
      /google-analytics|googletagmanager|facebook|hotjar|intercom|doubleclick/,
      r => r.abort()
    )

    // Ağ yanıtlarını kaydet
    this.page.on('response', (resp) => {
      try {
        this._networkLog.push({
          url:    resp.url(),
          status: resp.status(),
          method: resp.request().method(),
        })
      } catch (_) {}
    })

    this._debugListeners   = attachPageListeners(this.page)
    this._consoleErrors    = this._debugListeners.consoleErrors
    this._networkResponses = this._debugListeners.networkResponses

    await this.logger.info('[context] Temiz BrowserContext + Trace başlatıldı.')
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Adım Teşhisi — her navigasyon sonrası çağrılır
  // Geri döner: { inputCount, formCount, buttonCount, iframeUrls, hasCf, isExpired, is403, is403201 }
  // ─────────────────────────────────────────────────────────────────────────
  async _stepDiagnose(step, httpStatus = null) {
    const tag = `[diag:${step}]`
    try {
      const url   = this.page.url()
      const title = await this.page.title().catch(() => '')

      // HTTP status
      if (httpStatus !== null) {
        await this.logger.info(`${tag} HTTP ${httpStatus} | URL: ${url}`)
      } else {
        await this.logger.info(`${tag} URL: ${url}`)
      }
      await this.logger.info(`${tag} title="${title}"`)

      // DOM metrikleri + navigator flags
      const dom = await this.page.evaluate(() => {
        const inputs  = Array.from(document.querySelectorAll('input')).map(el => ({
          type:  el.type, name: el.name, id: el.id,
          placeholder: el.placeholder, autocomplete: el.autocomplete,
          visible: el.offsetParent !== null,
        }))
        const forms   = Array.from(document.querySelectorAll('form')).map(el => ({
          id: el.id, name: el.name, action: el.action,
        }))
        const buttons = Array.from(document.querySelectorAll('button, input[type="submit"]')).map(el => ({
          type: el.type, text: (el.textContent ?? '').trim().slice(0, 80),
          id: el.id, visible: el.offsetParent !== null,
        }))
        return {
          readyState:    document.readyState,
          bodyLen:       document.body ? document.body.innerHTML.length : 0,
          href:          location.href,
          inputs, forms, buttons,
          hasNuxt:       typeof window.__NUXT__         !== 'undefined',
          hasInitState:  typeof window.__INITIAL_STATE__ !== 'undefined',
          hasNextData:   typeof window.__NEXT_DATA__     !== 'undefined',
          webdriver:     navigator.webdriver,
          userAgent:     navigator.userAgent,
          htmlHead:      document.documentElement.outerHTML.slice(0, 3000),
        }
      })

      await this.logger.info(
        `${tag} readyState=${dom.readyState} | bodyLen=${dom.bodyLen} | ` +
        `inputs=${dom.inputs.length} | forms=${dom.forms.length} | buttons=${dom.buttons.length}`
      )
      await this.logger.info(
        `${tag} navigator.webdriver=${dom.webdriver} | UA=${dom.userAgent.slice(0, 80)}`
      )

      // Framework
      const fw = [
        dom.hasNuxt      && 'Nuxt',
        dom.hasInitState && '__INITIAL_STATE__',
        dom.hasNextData  && 'Next.js',
      ].filter(Boolean)
      await this.logger.info(`${tag} Framework: ${fw.length ? fw.join(', ') : 'tespit edilmedi'}`)

      // Input listesi
      if (dom.inputs.length > 0) {
        for (const inp of dom.inputs) {
          await this.logger.info(
            `${tag} INPUT type="${inp.type}" name="${inp.name}" id="${inp.id}" ` +
            `placeholder="${inp.placeholder}" autocomplete="${inp.autocomplete}" visible=${inp.visible}`
          )
        }
      } else {
        await this.logger.info(`${tag} INPUT: yok`)
      }

      // Form listesi
      if (dom.forms.length > 0) {
        for (const f of dom.forms) {
          await this.logger.info(`${tag} FORM id="${f.id}" name="${f.name}" action="${f.action}"`)
        }
      } else {
        await this.logger.info(`${tag} FORM: yok`)
      }

      // Button listesi
      if (dom.buttons.length > 0) {
        for (const b of dom.buttons) {
          await this.logger.info(
            `${tag} BUTTON type="${b.type}" text="${b.text}" id="${b.id}" visible=${b.visible}`
          )
        }
      } else {
        await this.logger.info(`${tag} BUTTON: yok`)
      }

      // HTML ilk 3000 karakter
      await this.logger.info(`${tag} HTML(0:3000): ${dom.htmlHead}`)

      // iframe URL'leri
      const frames    = this.page.frames()
      const iframeUrls = frames.map(f => f.url()).filter(u => u && u !== 'about:blank')
      for (const u of iframeUrls) {
        await this.logger.info(`${tag} IFRAME: ${u}`)
      }
      if (iframeUrls.length === 0) {
        await this.logger.info(`${tag} IFRAME: yok`)
      }

      // Özel tespitler
      const hasCfFrame   = iframeUrls.some(u => u.includes('challenges.cloudflare.com'))
      const hasCfTitle   = ['bir dakika lütfen', 'just a moment', 'please wait', 'checking your browser']
        .some(cf => title.toLowerCase().includes(cf))
      const hasCf        = hasCfFrame || hasCfTitle

      const pageContent  = await this.page.content().catch(() => '')
      const is403201     = /\{"code"\s*:\s*"4032/.test(pageContent)
      const is403        = (httpStatus === 403) || is403201 ||
        pageContent.includes('"code":"403') || pageContent.includes('"code": "403')
      const isExpired    = isSessionExpired(url, title, pageContent)

      await this.logger.info(
        `${tag} [TEŞHİS] CF=${hasCf} | is403=${is403} | is403201=${is403201} | ` +
        `sessionExpired=${isExpired} | CF-Turnstile=${hasCfFrame}`
      )

      return {
        inputCount:  dom.inputs.length,
        formCount:   dom.forms.length,
        buttonCount: dom.buttons.length,
        iframeUrls,
        hasCf, hasCfFrame, is403, is403201, isExpired,
        url, title, pageContent,
        dom,
      }
    } catch (err) {
      await this.logger.warning(`${tag} evaluate hatası: ${err.message}`)
      return { inputCount: 0, formCount: 0, buttonCount: 0, iframeUrls: [],
               hasCf: false, hasCfFrame: false, is403: false, is403201: false,
               isExpired: false, url: this.page.url(), title: '', pageContent: '', dom: {} }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Tam Debug Dump — tüm dosyalar + trace.zip kaydedilir
  // ─────────────────────────────────────────────────────────────────────────
  async _saveFullDebugDump(label) {
    const slug = label.replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 60)
    const ts   = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const dir  = path.join(DEBUG_DIR, `${ts}_${slug}`)
    fs.mkdirSync(dir, { recursive: true })

    await this.logger.info(`[dump] Tam debug dump başlatıldı → ${dir}`)

    // screenshot.png
    try {
      await this.page.screenshot({ path: path.join(dir, 'screenshot.png'), fullPage: true })
      await this.logger.info(`[dump] ✓ screenshot.png`)
    } catch (e) { await this.logger.warning(`[dump] screenshot hatası: ${e.message}`) }

    // page.html
    try {
      const html = await this.page.content()
      fs.writeFileSync(path.join(dir, 'page.html'), html, 'utf8')
      await this.logger.info(`[dump] ✓ page.html (${(html.length / 1024).toFixed(1)} KB)`)
    } catch (e) { await this.logger.warning(`[dump] page.html hatası: ${e.message}`) }

    // network.json
    try {
      fs.writeFileSync(path.join(dir, 'network.json'), JSON.stringify(this._networkLog, null, 2), 'utf8')
      await this.logger.info(`[dump] ✓ network.json (${this._networkLog.length} istek)`)
    } catch (e) { await this.logger.warning(`[dump] network.json hatası: ${e.message}`) }

    // cookies.json
    try {
      const cookies = await this.context.cookies()
      fs.writeFileSync(path.join(dir, 'cookies.json'), JSON.stringify(cookies, null, 2), 'utf8')
      await this.logger.info(`[dump] ✓ cookies.json (${cookies.length} cookie)`)
    } catch (e) { await this.logger.warning(`[dump] cookies.json hatası: ${e.message}`) }

    // localstorage.json
    try {
      const ls = await this.page.evaluate(() => {
        const out = {}
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i)
          out[k]  = localStorage.getItem(k)
        }
        return out
      })
      fs.writeFileSync(path.join(dir, 'localstorage.json'), JSON.stringify(ls, null, 2), 'utf8')
      await this.logger.info(`[dump] ✓ localstorage.json`)
    } catch (e) { await this.logger.warning(`[dump] localstorage.json hatası: ${e.message}`) }

    // console.log
    try {
      const consoleText = this._consoleErrors.join('\n')
      fs.writeFileSync(path.join(dir, 'console.log'), consoleText, 'utf8')
      await this.logger.info(`[dump] ✓ console.log (${this._consoleErrors.length} satır)`)
    } catch (e) { await this.logger.warning(`[dump] console.log hatası: ${e.message}`) }

    // trace.zip — Playwright Trace Viewer
    try {
      const tracePath = path.join(dir, 'trace.zip')
      await this.context.tracing.stop({ path: tracePath })
      await this.logger.info(`[dump] ✓ trace.zip — "npx playwright show-trace ${tracePath}" komutuyla açın`)
      // Yeni trace başlat (context hâlâ açıksa)
      await this.context.tracing.start({ screenshots: true, snapshots: true, sources: false }).catch(() => {})
    } catch (e) { await this.logger.warning(`[dump] trace.zip hatası: ${e.message}`) }

    await this.logger.info(`[dump] ─── Dump klasörü: ${dir} ───`)
    return dir
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Cookie popup kapat — page + tüm iframe'ler
  // ─────────────────────────────────────────────────────────────────────────
  async _clickCookieInContext(ctx) {
    for (const text of COOKIE_BUTTON_TEXTS) {
      try {
        const btn = await ctx.$(`button:has-text("${text}")`)
        if (btn && await btn.isVisible().catch(() => false)) {
          await btn.click({ timeout: 3000 })
          return text
        }
      } catch (_) {}
    }
    for (const sel of COOKIE_CSS_SELECTORS) {
      try {
        const btn = await ctx.$(sel)
        if (btn && await btn.isVisible().catch(() => false)) {
          await btn.click({ timeout: 3000 })
          return sel
        }
      } catch (_) {}
    }
    return null
  }

  async _acceptCookies() {
    const mainResult = await this._clickCookieInContext(this.page)
    if (mainResult) {
      await this.page.waitForTimeout(2000)
      await this.logger.info(`[cookie] ✓ Çerez popup kapatıldı (ana sayfa) — "${mainResult}"`)
      return { closed: true, via: mainResult }
    }
    for (const frame of this.page.frames()) {
      const fUrl = frame.url()
      if (!fUrl || fUrl === 'about:blank') continue
      const r = await this._clickCookieInContext(frame)
      if (r) {
        await this.page.waitForTimeout(2000)
        await this.logger.info(`[cookie] ✓ Çerez popup kapatıldı (iframe: ${fUrl}) — "${r}"`)
        return { closed: true, via: r }
      }
    }
    return { closed: false, via: null }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Cloudflare auto-challenge bekle (sadece JS challenge geçer)
  // ─────────────────────────────────────────────────────────────────────────
  async _waitForCloudflare(maxMs = 20000) {
    const CF_TITLES = ['bir dakika lütfen', 'just a moment', 'please wait',
                       'checking your browser', 'lütfen bekleyin']
    const isCfTitle = (t) => CF_TITLES.some(cf => (t ?? '').toLowerCase().includes(cf))
    const isCfFrame = () => this.page.frames().some(f => f.url().includes('challenges.cloudflare.com'))

    const startTitle = await this.page.title().catch(() => '')
    if (!isCfTitle(startTitle) && !isCfFrame()) return false

    await this.logger.warning(`[cf] Cloudflare challenge: "${startTitle}" — max ${maxMs / 1000}s bekleniyor`)
    const deadline = Date.now() + maxMs
    while (Date.now() < deadline) {
      await this.page.waitForTimeout(1500)
      const title = await this.page.title().catch(() => '')
      if (!isCfTitle(title) && !isCfFrame()) {
        await this.logger.info(`[cf] ✓ Geçildi — yeni başlık: "${title}"`)
        return true
      }
    }
    await this.logger.warning(`[cf] ${maxMs / 1000}s içinde geçilemedi.`)
    return false
  }

  // ─────────────────────────────────────────────────────────────────────────
  // VFS Girişi — TEŞHİS MODU, retry yok
  // ─────────────────────────────────────────────────────────────────────────
  async login() {
    const cfg = this.getVfsConfig()
    if (!cfg) {
      await this.logger.error(`Config yok: "${this.account.country}" — vfs-urls.js dosyasını kontrol edin.`)
      return false
    }

    await this.logger.info(`VFS giriş deneniyor: ${this.account.email}`)

    const EMAIL_SELECTORS = [
      'input[type="email"]', 'input[name="email"]', 'input[id*="email"]',
      'input[type="text"]', 'input[autocomplete="username"]',
      'input[formcontrolname="username"]', 'input[formcontrolname="email"]',
      'input[formcontrolname="loginId"]', 'input[name="username"]',
      'input[id*="username"]', '#email',
    ]
    const PASSWORD_SELECTORS = [
      'input[type="password"]', 'input[name="password"]',
      'input[id*="password"]', 'input[formcontrolname="password"]', '#password',
    ]
    const SUBMIT_SELECTORS = [
      'button[type="submit"]', 'button.mat-raised-button', 'button.mat-flat-button',
      'input[type="submit"]', '.login-btn',
    ]

    const countrySlug = (this.account.country ?? 'unknown').replace(/\s/g, '_')

    try {
      // ══════════════════════════════════════════════════
      // ADIM 1 — Ana sayfa
      // ══════════════════════════════════════════════════
      await this.logger.info(`[adım-1] Ana sayfa açılıyor: ${cfg.home}`)
      let resp = await this.page.goto(cfg.home, { waitUntil: 'domcontentloaded', timeout: 30000 })
      await this.page.waitForTimeout(1500)
      await this._waitForCloudflare(12000)

      let d1 = await this._stepDiagnose('home', resp?.status() ?? null)

      if (d1.is403201) {
        await this.logger.error('[adım-1] ✗ VFS 403201 IP bloğu — ana sayfada tespit edildi.')
        await this._saveFullDebugDump(`ip_block_home_${countrySlug}`)
        this._ipBlocked = true
        return false
      }
      if (d1.hasCfFrame) {
        await this.logger.error('[adım-1] ✗ Cloudflare Turnstile — ana sayfada tespit edildi.')
        await this._saveFullDebugDump(`cf_turnstile_home_${countrySlug}`)
        this._loginFailed = true
        return false
      }

      // Cookie popup
      const c1 = await this._acceptCookies()
      if (!c1.closed) await this.logger.info('[adım-1] Çerez popup yok.')

      // ══════════════════════════════════════════════════
      // ADIM 2 — Login sayfası
      // ══════════════════════════════════════════════════
      await this.logger.info(`[adım-2] Login sayfasına gidiliyor: ${cfg.login}`)
      resp = await this.page.goto(cfg.login, { waitUntil: 'domcontentloaded', timeout: 30000 })

      await this._waitForCloudflare(25000)
      try { await this.page.waitForLoadState('networkidle', { timeout: 10000 }) } catch (_) {}

      let d2 = await this._stepDiagnose('login', resp?.status() ?? null)

      // ── Blok tespitleri ──────────────────────────────
      if (d2.is403201) {
        await this.logger.error('[adım-2] ✗ VFS 403201 IP bloğu — login sayfasında.')
        await this._saveFullDebugDump(`ip_block_login_${countrySlug}`)
        this._ipBlocked = true
        return false
      }
      if (d2.hasCfFrame) {
        await this.logger.error(
          '[adım-2] ✗ Cloudflare Turnstile tespit edildi.\n' +
          '  Sebep: Headless Chromium bot imzası Turnstile tarafından yakalandı.\n' +
          '  Çözüm: (a) Residential proxy, (b) 2captcha/CapSolver Turnstile API, (c) playwright-extra stealth.'
        )
        await this._saveFullDebugDump(`cf_turnstile_login_${countrySlug}`)
        this._loginFailed = true
        return false
      }
      if (d2.is403) {
        await this.logger.error('[adım-2] ✗ HTTP 403 — erişim engellendi.')
        await this._saveFullDebugDump(`http403_login_${countrySlug}`)
        this._ipBlocked = true
        return false
      }
      if (d2.isExpired) {
        await this.logger.error('[adım-2] ✗ Session Expired sayfası.')
        await this._saveFullDebugDump(`session_expired_login_${countrySlug}`)
        this._loginFailed = true
        return false
      }

      // Cookie popup (login sayfasında)
      const c2 = await this._acceptCookies()
      if (!c2.closed) await this.logger.info('[adım-2] Login sayfasında çerez popup yok.')

      // ══════════════════════════════════════════════════
      // ADIM 3 — Form tespiti
      // ══════════════════════════════════════════════════
      await this.logger.info('[adım-3] Login formu aranıyor...')

      // 3-A: doğrudan ara
      let emailSel  = await this._findSelector(EMAIL_SELECTORS)
      let pwSel     = null
      let submitSel = null
      let formFrame = null

      if (emailSel) {
        await this.logger.info(`[adım-3] ✓ Email selector: "${emailSel}" (ana sayfa)`)
      } else {
        // 3-B: 4s + tekrar
        await this.page.waitForTimeout(4000)
        let d3b = await this._stepDiagnose('form-wait-4s')
        emailSel = await this._findSelector(EMAIL_SELECTORS)

        if (!emailSel) {
          // 3-C: iframe tara
          await this.logger.info('[adım-3] Ana DOM\'da bulunamadı — iframe taranıyor...')
          for (const frame of this.page.frames()) {
            const fUrl = frame.url()
            if (!fUrl || fUrl === 'about:blank') continue
            const fe = await this._findSelector(EMAIL_SELECTORS, frame)
            if (fe) {
              emailSel  = fe
              formFrame = frame
              await this.logger.info(`[adım-3] ✓ Email selector: "${fe}" (iframe: ${fUrl})`)
              break
            }
          }
        }

        if (!emailSel) {
          // ─── FORM BULUNAMADI → kesin teşhis ve dump ──
          await this.logger.error(
            '[adım-3] ✗ Login formu hiçbir yerde bulunamadı.\n' +
            `  inputs=${d3b.inputCount} | forms=${d3b.formCount} | iframes=${d3b.iframeUrls.length}\n` +
            `  CF-Turnstile=${d3b.hasCfFrame} | 403=${d3b.is403} | SessionExpired=${d3b.isExpired}\n` +
            '  Lütfen trace.zip ve page.html dosyalarını inceleyin.'
          )
          await this._saveFullDebugDump(`form_not_found_${countrySlug}`)
          this._loginFailed = true
          return false
        }
      }

      // Password + submit
      pwSel     = await this._findSelector(PASSWORD_SELECTORS, formFrame)
      submitSel = await this._findSelector(SUBMIT_SELECTORS,   formFrame)
      if (pwSel)     await this.logger.info(`[adım-3] ✓ Password selector: "${pwSel}"`)
      else           await this.logger.warning('[adım-3] Password alanı bulunamadı.')
      if (submitSel) await this.logger.info(`[adım-3] ✓ Submit selector: "${submitSel}"`)
      else           await this.logger.warning('[adım-3] Submit butonu yok — Enter kullanılacak.')

      // ══════════════════════════════════════════════════
      // ADIM 4 — Form doldur ve giriş yap
      // ══════════════════════════════════════════════════
      await this.logger.info('[adım-4] E-posta ve şifre dolduruluyor...')
      const ctx = formFrame ?? this.page
      if (formFrame) {
        await ctx.fill(emailSel, this.account.email)
        await this.page.waitForTimeout(400 + Math.random() * 400)
        if (pwSel) await ctx.fill(pwSel, this.account.encrypted_password)
      } else {
        await this.humanType(emailSel, this.account.email)
        if (pwSel) await this.humanType(pwSel, this.account.encrypted_password)
      }
      await this.screenshot('02_filled')

      await this.logger.info('[adım-4] Submit...')
      if (submitSel) {
        await ctx.click(submitSel)
      } else {
        await ctx.press(pwSel ?? emailSel, 'Enter')
      }
      await this.page.waitForLoadState('networkidle', { timeout: 25000 }).catch(() => {})
      await this.page.waitForTimeout(2000)
      await this.screenshot('03_after_login')

      // ══════════════════════════════════════════════════
      // ADIM 5 — Giriş sonrası doğrulama
      // ══════════════════════════════════════════════════
      let d5 = await this._stepDiagnose('after-login')

      if (d5.isExpired) {
        await this.logger.error('[adım-5] ✗ Giriş sonrası Session Expired.')
        await this._saveFullDebugDump(`session_expired_after_login_${countrySlug}`)
        this._loginFailed = true
        return false
      }
      if (d5.url.includes('/login') && (
        d5.pageContent.includes('incorrect') || d5.pageContent.includes('invalid') ||
        d5.pageContent.includes('hatalı')    || d5.pageContent.includes('wrong')
      )) {
        await this.logger.error('[adım-5] ✗ Hatalı kullanıcı adı veya şifre.')
        await this._saveFullDebugDump(`wrong_credentials_${countrySlug}`)
        this._loginFailed = true
        return false
      }

      // Başarı
      this.loggedIn      = true
      this._loginSuccess = true
      await this.logger.success(`[adım-5] ✓ VFS girişi başarılı — ${d5.url}`)
      return true

    } catch (err) {
      await this.logger.error(`VFS giriş istisnası: ${err.message}`)
      await this._saveFullDebugDump(`exception_${countrySlug}`).catch(() => {})
      this._loginFailed = true
      return false
    }
  }

  getVfsConfig() {
    return getVfsConfig(this.account.country)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Selector listesinde ilk bulunanı döndür
  // ─────────────────────────────────────────────────────────────────────────
  async _findSelector(list, context = null) {
    const ctx = context ?? this.page
    for (const sel of list) {
      try {
        const el = await ctx.$(sel)
        if (el) return sel
      } catch (_) {}
    }
    return null
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Randevu Slotlarını Kontrol Et
  // ─────────────────────────────────────────────────────────────────────────
  async checkSlots() {
    if (!this.loggedIn) {
      const ok = await this.login()
      if (!ok) return []
    }

    const cfg = this.getVfsConfig()
    await this.logger.info(`Randevu sayfasına gidiliyor: ${cfg.appointment}`)

    try {
      await this.page.goto(cfg.appointment, { waitUntil: 'networkidle', timeout: 30000 })
      await this.screenshot('04_appointment_page')

      const apptUrl     = this.page.url()
      const apptTitle   = await this.page.title().catch(() => '')
      const apptContent = await this.page.content().catch(() => '')
      await this.logger.info(`Randevu sayfası açıldı — URL: ${apptUrl}`)

      if (isSessionExpired(apptUrl, apptTitle, apptContent)) {
        await this.logger.warning('[session] Randevu sayfasında Session Expired.')
        this.loggedIn = false
        const retryOk = await this.login()
        if (!retryOk) return []
        return await this.checkSlots()
      }

      const apptCheck = validateLoginPage(apptUrl, apptTitle)
      if (!apptCheck.valid) {
        await this.logger.error(`Randevu sayfası geçersiz: ${apptCheck.reason}`)
        if (apptCheck.reason.toLowerCase().includes('ip')) this._ipBlocked = true
        return []
      }

      if (this.account.city) {
        try {
          await this.page.selectOption('select[name*="city"], select[id*="city"], #ddlCity', { label: this.account.city }, { timeout: 5000 })
          await this.page.waitForLoadState('networkidle', { timeout: 10000 })
        } catch (_) { await this.logger.warning('Şehir seçimi yapılamadı.') }
      }

      if (this.account.visa_type) {
        try {
          await this.page.selectOption('select[name*="visa"], select[id*="visa"], #ddlVisaCategory', { label: this.account.visa_type }, { timeout: 5000 })
          await this.page.waitForLoadState('networkidle', { timeout: 10000 })
        } catch (_) { await this.logger.warning('Vize tipi seçimi yapılamadı.') }
      }

      await this.screenshot('05_slot_selection')
      await this.logger.info('Randevu slotları taranıyor...')

      const slots = await this.page.evaluate(() => {
        const results = []
        document.querySelectorAll('[class*="available"], [class*="slot"], .appointment-date, td.enabled, td[data-date]').forEach(el => {
          const date = el.getAttribute('data-date') ?? el.textContent?.trim()
          if (date && date.length > 0) results.push({ date, time: null, center: null })
        })
        if (results.length === 0) {
          document.querySelectorAll('tr, .slot-item, .time-slot').forEach(row => {
            const text      = row.textContent ?? ''
            const dateMatch = text.match(/(\d{1,2}[\/\.\-]\d{1,2}[\/\.\-]\d{4}|\d{4}-\d{2}-\d{2})/)
            const timeMatch = text.match(/(\d{1,2}:\d{2})/)
            if (dateMatch && (row.classList.contains('available') || row.querySelector('[class*="available"]'))) {
              results.push({ date: dateMatch[1], time: timeMatch?.[1] ?? null, center: null })
            }
          })
        }
        return results
      })

      this._slotCheckSuccess = true
      await this.logger.info(`Randevu kontrol tamamlandı — ${slots.length} slot bulundu.`)
      if (slots.length > 0) {
        await this.logger.success(`✅ ${slots.length} müsait randevu: ${slots.map(s => s.date).join(', ')}`)
      } else {
        await this.logger.info('Randevu bulunamadı — şu an müsait slot yok.')
      }
      return slots

    } catch (err) {
      await this.screenshot('error_slots')
      await this.logger.error(`Randevu kontrol hatası: ${err.message}`)
      await this._saveFullDebugDump(`slots_error_${(this.account.country ?? 'unknown').replace(/\s/g, '_')}`).catch(() => {})
      return []
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Başvuran formu doldur
  // ─────────────────────────────────────────────────────────────────────────
  async fillApplicantForm(applicant) {
    const fill = async (sel, val) => {
      if (!val) return
      try { const el = await this.page.$(sel); if (el) { await el.clear(); await this.humanType(sel, val) } } catch (_) {}
    }
    await fill('input[name*="first"], #txtFirstName', applicant.first_name)
    await fill('input[name*="last"],  #txtLastName',  applicant.last_name)
    await fill('input[name*="passport"], #txtPassportNo', applicant.passport_number)
    await fill('input[name*="dob"],   input[type="date"]', applicant.date_of_birth)
    await fill('input[name*="phone"], #txtPhone', applicant.phone)
    await fill('input[name*="email"], #txtEmail', applicant.email)
  }

  async humanType(selector, text) {
    await this.page.click(selector)
    await this.page.fill(selector, '')
    for (const char of text) {
      await this.page.keyboard.type(char, { delay: 30 + Math.random() * 50 })
    }
  }

  async screenshot(name) {
    try {
      const file = path.join(SCREENSHOT_DIR, `${Date.now()}_${name}.png`)
      await this.page.screenshot({ path: file, fullPage: false })
    } catch (_) {}
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Tarayıcıyı kapat
  // ─────────────────────────────────────────────────────────────────────────
  async close() {
    try { if (this._debugListeners) this._debugListeners.stop() } catch (_) {}
    try { if (this.context) await this.context.close() } catch (_) {}
    try { if (this.browser) await this.browser.close() } catch (_) {}
    this.browser = null; this.context = null; this.page = null
    this.loggedIn = false; this._debugListeners = null
    this._consoleErrors = []; this._networkResponses = []; this._networkLog = []
  }
}

module.exports = { VfsPlaywrightClient }
